/**
 * Known-defect conformance — the durability autopsy this suite exists to keep answered.
 *
 *  2026-09-16 (discovery-lab `.agent/autopsies/2026-09-16-meta-harness-continuation.md`,
 *    agent-runtime#1225, fixed by the #1356 series): after a completed-but-unmet drive, the
 *    unmet-contract re-entry used to hand the director ONLY the unmet-items steer. On a
 *    retained provider the session is re-attached so the steer continues a live conversation;
 *    on the NON-retained path every drive gets a NEW environment, so the director re-entered a
 *    fresh session holding a fragment — no original task, no run state. The autopsy's run spent
 *    ~20 minutes and ~2.0M input tokens re-deriving infrastructure it already had. The fix
 *    (`composeReentryTask`) composes the original task, the completion contract, and the
 *    coordinator's run state; this case pins that contract on the real re-entry path.
 */

import type { AgentProfile } from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import { runGraph } from '../../src/runtime/supervise/graph'
import { testContinuation } from '../helpers/continuation'
import { conformanceGraph } from '../helpers/durability/conformance-graph'

describe('known defect: 2026-09-16 re-entry lost the director state (non-retained path)', () => {
  it('an unmet-contract re-entry carries the original task and run state, not a fragment', {
    timeout: 120_000,
  }, async () => {
    const tasks: unknown[] = []
    // A NON-RETAINED drive harness: every invocation is a fresh environment with no live
    // session to continue — the autopsy's provider shape.
    const driveHarness = async (args: { task: unknown }): Promise<void> => {
      tasks.push(args.task)
    }
    const rootProfile: AgentProfile = {
      name: 'conductor',
      harness: 'opencode',
      model: { provider: 'offline', default: 'offline/conductor' },
      prompt: { systemPrompt: 'Drive the workers.' },
      tools: {
        agent_runtime_coordination_spawn_worker: true,
        agent_runtime_coordination_submit_result: true,
      },
    }
    const graph = conformanceGraph()
    // The root node goes external: the drive harness IS the director's environment.
    graph.nodes[0] = { id: 'conductor', profile: rootProfile }
    const res = await runGraph(graph, {
      runId: 'reentry-contract',
      // One continuation; the second barren turn pauses until the continuation deadline, which
      // ends the loop.
      continuation: testContinuation({ maxBarren: 1, deadline: Date.now() + 10_000 }),
      workerSlots: 3,
      maxTurns: 8,
      perWorker: { maxIterations: 20, maxTokens: 100_000 },
      driveHarness,
      makeLeafAgent: () => {
        throw new Error('the unmet-contract drive never spawns in this case')
      },
    })
    // The run completes (undelivered) at the continuation deadline.
    expect(res.result.kind).toBe('no-winner')
    expect(tasks.length).toBe(2)

    // THE CONTRACT (the shape `composeReentryTask` on fix/restore-replaced-director-workspace
    // implements): a re-entry into a FRESH environment must be self-sufficient — the original
    // task presented as the run's objective, plus the coordinator's run state (journal position,
    // live/settled workers), not the unmet-items fragment alone.
    const reentry = JSON.stringify(tasks[1])
    expect(reentry).toMatch(/original task of the run/i)
    expect(reentry).toMatch(/Journal: \d+ rows/i)
  })
})
