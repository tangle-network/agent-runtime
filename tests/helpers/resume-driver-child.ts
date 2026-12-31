/**
 * One PHASE of a durable run driven by the BUILT-IN coordination driver (`supervise`), executed as
 * its own OS process so the coordinator's death is a real one.
 *
 * Usage: `node --import tsx resume-driver-child.ts <dir> <runId> <phase:1|2|control>`
 *
 * Phase `1` SIGKILLs itself from inside the brain the instant its wakes have delivered three
 * settlements — no unwinding, no flush. Phase `2` is a brand-new process pointed at the SAME dir + runId. Phase
 * `control` runs the identical script start-to-finish in a fresh directory.
 *
 * Every phase runs the SAME brain script — five keyed workers, then end the turn until Runtime has
 * woken it with every settlement it will get. The
 * brain is deliberately NOT resume-aware: it re-issues the identical plan every time. The runtime
 * must return committed work and refuse a potentially live prior execution, never duplicate it.
 */

import { appendFileSync } from 'node:fs'
import type { AgentProfile } from '@tangle-network/agent-interface'
import type {
  Agent,
  AgentSpec,
  Executor,
  ExecutorResult,
  UsageEvent,
} from '../../src/runtime/supervise/types'
import { spendFromUsageEvents } from '../../src/runtime/supervise/usage-metering'
import type { ToolLoopChat } from '../../src/runtime/tool-loop'
import { superviseForTest } from './runtime-with-test-brain'

const [dir, runId, phase] = process.argv.slice(2)
if (
  dir === undefined ||
  runId === undefined ||
  (phase !== '1' && phase !== '2' && phase !== 'control')
) {
  throw new Error('usage: resume-driver-child.ts <dir> <runId> <1|2|control>')
}

/** Append-only proof of which workers actually RAN their paid execution in THIS process. The
 *  acceptance claim is exactly "phase 2's log holds none of the workers phase 1 committed". */
const execLog = `${dir}/exec-${phase}.log`
const recordExec = (name: string): void => {
  appendFileSync(execLog, `${name}\n`)
}

/** The five paid assignments. Scores ascend, so the winner is `w5` — an assignment that is still
 *  in flight when phase 1 dies, making the final output reachable only by combining both
 *  processes' work. */
const workers = [
  { key: 'w1', out: 'W1', score: 0.1 },
  { key: 'w2', out: 'W2', score: 0.2 },
  { key: 'w3', out: 'W3', score: 0.3 },
  { key: 'w4', out: 'W4', score: 0.4 },
  { key: 'w5', out: 'W5', score: 0.5 },
] as const

/** Workers that must NOT have settled when phase 1 dies, so the kill lands with exactly three
 *  committed assignments and two in flight. */
const hangsInPhase1 = new Set(['w4', 'w5'])

const workerUsage: UsageEvent[] = [
  { kind: 'iteration' },
  { kind: 'tokens', input: 10, output: 10 },
  { kind: 'cost', usd: 0.01 },
]
const workerSpend = spendFromUsageEvents(workerUsage)

function offlineProfile(name: string): AgentProfile {
  return {
    name,
    harness: 'cli-base',
    model: { provider: 'offline', default: `offline/${name}` },
  }
}

function leafAgent(
  name: string,
  out: string,
  score: number,
  hang: boolean,
): Agent<unknown, string> {
  const executor: Executor<string> = {
    runtime: 'router',
    execute(): AsyncIterable<UsageEvent> {
      recordExec(name)
      return (async function* () {
        for (const ev of workerUsage) yield ev
        if (hang) await new Promise<never>(() => {})
      })()
    },
    teardown: async () => ({ destroyed: true }),
    resultArtifact: (): ExecutorResult<string> => ({
      outRef: `mock:${name}`,
      out,
      verdict: { score, valid: true },
      spent: workerSpend,
    }),
  }
  const spec: AgentSpec = {
    profile: offlineProfile(name),
    harness: null,
    executor: executor as Executor<unknown>,
  }
  return { name, act: async () => out, executorSpec: spec } as Agent<unknown, string> & {
    executorSpec: AgentSpec
  }
}

/** Per-brain-turn inference cost — deterministic, so the run's driver-inference channel is a
 *  countable number of turns rather than a wall-clock artifact. */
const brainUsage = { input: 100, output: 20 }

let spawnedPlan = false
let observedToolResultCount = 0
const inDoubtRefusals: string[] = []
let lastTurnInput = ''
const brain: ToolLoopChat = async (messages, tools) => {
  // A compaction offers no tools.
  if (tools.length > 0) lastTurnInput = messages.map((m) => String(m.content ?? '')).join('\n')
  const toolResults = messages.filter((m) => m.role === 'tool').map((m) => String(m.content ?? ''))
  for (const result of toolResults.slice(observedToolResultCount)) {
    if (result.includes('"error":"in-doubt"')) inDoubtRefusals.push(result)
  }
  observedToolResultCount = toolResults.length
  // A wake lists each settlement as one `"type":"settled"` event line.
  const settlementsPulled = messages
    .filter((m) => m.role === 'user')
    .reduce((count, m) => count + String(m.content ?? '').split('"type":"settled"').length - 1, 0)

  // PHASE 1 CRASH: three assignments are committed (their blob + `settled` record are fsynced
  // before a wake can deliver them), two are still running. Die the way a real process dies.
  if (phase === '1' && settlementsPulled >= 3) process.kill(process.pid, 'SIGKILL')

  if (!spawnedPlan) {
    spawnedPlan = true
    return {
      toolCalls: workers.map((w, i) => ({
        id: `spawn-${i}`,
        name: 'spawn_worker',
        arguments: JSON.stringify({
          profile: offlineProfile(w.key),
          task: `do ${w.key}`,
          label: w.key,
          key: w.key,
        }),
      })),
      usage: brainUsage,
    }
  }

  // Ending the turn is the wait: Runtime wakes the brain with each settlement, and closes the run
  // once nothing is queued and nothing is live.
  return { content: 'waiting for the workers', toolCalls: [], usage: brainUsage }
}

const result = await superviseForTest(
  {
    ...offlineProfile('root'),
    tools: {
      agent_runtime_coordination_spawn_worker: true,
    },
  },
  'five assignments',
  {
    budget: { maxIterations: 200, maxTokens: 500_000 },
    // Explicit per-worker ceiling: the default is a quarter of the pool, which would starve the
    // fifth spawn and make this a four-worker test.
    perWorker: { maxIterations: 5, maxTokens: 10_000 },
    makeWorkerAgent: (profile) => {
      const name = String((profile as { name?: unknown } | undefined)?.name ?? '')
      const w = workers.find((x) => x.key === name)
      if (w === undefined) throw new Error(`unknown worker profile ${JSON.stringify(profile)}`)
      return leafAgent(w.key, w.out, w.score, phase === '1' && hangsInPhase1.has(w.key))
    },
    brain,
    // The resumed lead's history is dropped before each later turn.
    ...(phase === '2' ? { compaction: { thresholdTokens: 1 } } : {}),
    runId,
    runDir: dir,
    now: () => (phase === '2' ? 2_000 : 1_000),
  },
)

process.stdout.write(
  `${JSON.stringify({
    phase,
    kind: result.kind,
    out: result.kind === 'winner' ? result.out : null,
    spentTotal: result.spentTotal,
    spentBreakdown: result.kind === 'winner' ? result.spentBreakdown : undefined,
    usage: result.usage,
    settledNodes: result.tree.nodes
      .filter((n) => n.status === 'done')
      .map((n) => n.label)
      .sort(),
    inDoubtRefusals,
    lastTurnInput,
  })}\n`,
)
