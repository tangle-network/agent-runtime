import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AgentProfile, canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import { leafSeam, offlineProfile } from '../../examples/graphs/shared'
import {
  InMemoryResultBlobStore,
  InMemorySpawnJournal,
} from '../../src/durable/in-memory-spawn-stores'
import type { CoordinationEvent } from '../../src/mcp/tools/coordination-events'
import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { FileCoordinationLog } from '../../src/runtime/supervise/coordination-log'
import { createExecutorRegistry } from '../../src/runtime/supervise/runtime'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent } from '../../src/runtime/supervise/types'

function call(tools: ReturnType<typeof createCoordinationTools>, name: string, args = {}) {
  const tool = tools.tools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`missing tool ${name}`)
  return tool.handler(args)
}

describe('native analyst assignment recovery', () => {
  it('replays a review as a finding, with its original source and profile, never as research', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'analyst-recovery-'))
    try {
      const log = new FileCoordinationLog(join(dir, 'coordination.jsonl'))
      const journal = new InMemorySpawnJournal()
      const blobs = new InMemoryResultBlobStore()
      const received: AgentProfile[] = []
      const makeWorkerAgent = leafSeam(received, {
        research: { withTrace: true, shots: [{ out: { claim: 'candidate' }, valid: true }] },
        reviewer: {
          shots: [{ out: { critique: 'needs independent validation' }, valid: true, score: 100 }],
        },
      })
      const runId = 'analyst-recovery'
      const events: CoordinationEvent[] = []
      const opts = {
        budget: { maxIterations: 20, maxTokens: 50_000 },
        runId,
        journal,
        blobs,
        executors: createExecutorRegistry(),
        maxDepth: 2,
        rootIdentity: {
          profileDigest: canonicalCandidateDigest({ profile: 'root' }),
          taskDigest: canonicalCandidateDigest('research'),
        },
      }
      const common = {
        blobs,
        makeWorkerAgent,
        perWorker: { maxIterations: 3, maxTokens: 3_000 },
        onEvent: async (event: CoordinationEvent, record: Parameters<typeof log.append>[1]) => {
          events.push(event)
          await log.append(runId, record, 'root')
        },
      }
      const root: Agent<unknown, unknown> = {
        name: 'root',
        act: async (_task, scope) => {
          const tools = createCoordinationTools({
            ...common,
            scope,
            analyzeOnSettle: [
              {
                kind: 'research-critique',
                agent: offlineProfile('reviewer', 'Critique the evidence.'),
                directive: 'Assess evidence quality, not acceptance.',
              },
            ],
          })
          await call(tools, 'spawn_worker', {
            profile: offlineProfile('research', 'Produce a candidate.'),
            task: 'candidate',
          })
          // The manager ends its turn; each wake delivers what arrived, until the review's finding.
          const received: Array<Record<string, unknown>> = []
          while (!received.some((event) => event.type === 'finding')) {
            const wake = await tools.awaitWake({
              signal: scope.signal,
              heartbeatMs: 60_000,
              debounceMs: 0,
            })
            if (wake === undefined) break
            received.push(...wake.events)
          }
          expect(received).toMatchObject([
            { type: 'settled' },
            {
              type: 'finding',
              analyst: 'research-critique',
              assignmentId: 'analyst:research-critique:o0',
            },
          ])
          expect(tools.settled()).toHaveLength(1)
          throw new Error('controller lost after review, before root settlement')
        },
      }
      await createSupervisor().run(root, 'research', opts)
      const prior = await log.load(runId, 'root')
      const assignment = prior.records.find(
        (record) => record.event.type === 'analyst-assignment',
      )?.event
      expect(assignment).toMatchObject({
        type: 'analyst-assignment',
        assignment: {
          kind: 'research-critique',
          assignmentId: 'analyst:research-critique:o0',
          sourceTrace: { status: 'available' },
          directive: 'Assess evidence quality, not acceptance.',
        },
      })
      const firstFinding = events.find((event) => event.type === 'finding')
      expect(firstFinding).toMatchObject({
        type: 'finding',
        finding: {
          analystWorkerId: expect.any(String),
          assignmentId: 'analyst:research-critique:o0',
        },
      })
      events.length = 0
      const resumed: Agent<unknown, unknown> = {
        name: 'root',
        act: async (_task, scope) => {
          const tools = createCoordinationTools({
            ...common,
            scope,
            priorJournal: prior.records,
            replaySettlements: true,
            // Current route configuration is deliberately absent. The recorded assignment owns
            // the identity of already executed work, not the operator's new configuration.
          })
          await tools.ready()
          expect(tools.settled()).toHaveLength(1)
          expect(events.filter((event) => event.type === 'finding')).toEqual([firstFinding])
          expect(events.filter((event) => event.type === 'settled')).toHaveLength(1)
          return { recovered: true }
        },
      }
      const recovered = await createSupervisor().run(resumed, 'research', { ...opts, resume: true })
      expect(recovered.kind).toBe('winner')
      expect(received.map((profile) => profile.name)).toEqual(['research', 'reviewer'])
      expect(events.filter((event) => event.type === 'finding')).toEqual([firstFinding])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

it('starts no lens, on settle or on request, once the dollar limit is used up', async () => {
  const blobs = new InMemoryResultBlobStore()
  const ran: string[] = []
  const root: Agent<unknown, unknown> = {
    name: 'root',
    act: async (_task, scope) => {
      // The manager's own turn takes the whole dollar while its worker runs.
      const spend = () =>
        scope.meter({ iterations: 0, tokens: { input: 1, output: 0 }, usd: 1, ms: 0 })
      const tools = createCoordinationTools({
        scope,
        blobs,
        makeWorkerAgent: leafSeam([], {
          research: { withTrace: true, shots: [{ out: 'candidate', valid: true, after: spend }] },
        }),
        perWorker: { maxIterations: 3, maxTokens: 3_000 },
        analysts: {
          kinds: [{ id: 'critique', description: 'Read the evidence', area: 'evidence' }],
          run: async (kind) => {
            ran.push(kind)
            return []
          },
        },
        analyzeOnSettle: ['critique'],
      })
      await call(tools, 'spawn_worker', {
        profile: offlineProfile('research', 'Produce a candidate.'),
        task: 'candidate',
      })
      const received: Array<Record<string, unknown>> = []
      while (!received.some((event) => event.type === 'finding')) {
        const wake = await tools.awaitWake({
          signal: scope.signal,
          heartbeatMs: 60_000,
          debounceMs: 0,
        })
        if (wake === undefined) break
        received.push(...wake.events)
      }
      const [worker] = tools.settled()
      const asked = await call(tools, 'run_analyst', { kind: 'critique', workerId: worker?.id })
      return { status: worker?.status, asked }
    },
  }
  const result = await createSupervisor().run(root, 'research', {
    budget: { maxIterations: 20, maxTokens: 50_000, maxUsd: 1 },
    runId: 'lens-limit',
    journal: new InMemorySpawnJournal(),
    blobs,
    executors: createExecutorRegistry(),
    maxDepth: 2,
  })
  expect(ran, 'lenses run after the limit was used up').toEqual([])
  expect(result).toMatchObject({
    kind: 'winner',
    out: {
      status: 'done',
      asked: {
        error: 'budget-exhausted',
        reason: expect.stringContaining("the run's dollar limit of $1 is closed: $1 is spent"),
      },
    },
  })
})
