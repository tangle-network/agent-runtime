import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FileObserverJournal } from '../../src/durable/observer-journal'
import { projectPursuit } from '../../src/durable/observer-projection'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import type {
  DriveHarness,
  DriveHarnessOwnerContext,
} from '../../src/runtime/supervise/supervisor-agent'
import type {
  Agent,
  AgentSpec,
  Budget,
  Executor,
  ExecutorResult,
  Spend,
  UsageEvent,
} from '../../src/runtime/supervise/types'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

const budget: Budget = { maxIterations: 100, maxTokens: 100_000 }
const perWorker: Budget = { maxIterations: 4, maxTokens: 1_000 }

/** A worker whose provider reports the prompt-cache split, so replay has cache classes to lose,
 *  after streaming `frames` deltas and an awaiting-result mark as a chatty Sandbox turn does. */
function cachingLeaf(
  name: string,
  input: number,
  cacheRead: number,
  cacheWrite: number,
  usd: number,
  frames = 0,
): Agent<unknown, unknown> {
  // Every prompt token is classified: the pool refuses a split whose classes exceed `input`.
  const tokens = {
    input,
    output: 20,
    freshInput: input - cacheRead - cacheWrite,
    cacheRead,
    cacheWrite,
  }
  const spent: Spend = { iterations: 1, tokens, usd, ms: 40 }
  const executor: Executor<unknown> = {
    runtime: 'caching-test-worker',
    execute() {
      return (async function* () {
        for (let frame = 0; frame < frames; frame += 1)
          yield { kind: 'progress', progress: { kind: 'text_delta', text: 'x' } } as UsageEvent
        if (frames > 0)
          yield {
            kind: 'progress',
            progress: { kind: 'awaiting-result', since: new Date().toISOString() },
          } as UsageEvent
        yield { kind: 'iteration' } as UsageEvent
        yield { kind: 'tokens', ...tokens } as UsageEvent
        yield { kind: 'cost', usd, usdKnown: true, provenance: 'provider-receipt' } as UsageEvent
      })()
    },
    teardown: () => Promise.resolve({ destroyed: true }),
    resultArtifact: (): ExecutorResult<unknown> => ({
      outRef: `usage:${name}`,
      out: { worker: name },
      verdict: { valid: true, score: 1 },
      spent,
    }),
  }
  const spec: AgentSpec = { profile: testAgentProfile(name), harness: null, executor }
  return { name, act: async () => ({ worker: name }), executorSpec: spec } as Agent<
    unknown,
    unknown
  > & { executorSpec: AgentSpec }
}

async function jsonRpc(url: string, method: string, params: unknown): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!response.ok) throw new Error(`coordination MCP returned ${response.status}`)
  await response.json()
}

describe('pursuit projection usage and totals', () => {
  it('replays one real supervised tree to the same ids, cache classes, and telescoping totals', async () => {
    const runDir = await mkdtemp(join(tmpdir(), 'pursuit-usage-'))
    const pursuitId = 'pursuit:usage-provenance'
    const runId = 'run:usage-provenance:1'
    const workers = ['reader', 'writer']
    // Drive 1 spawns both workers and ends its turn. Each wake brings settlements; the manager
    // stops once both have arrived.
    let settled = 0
    let drives = 0
    const driveHarness: DriveHarness = async ({ coordinationMcpUrl, task }) => {
      drives += 1
      if (drives === 1) {
        for (const label of workers) {
          await jsonRpc(coordinationMcpUrl, 'tools/call', {
            name: 'spawn_worker',
            arguments: { profile: testAgentProfile(label), task: `work as ${label}`, label },
          })
        }
        return
      }
      settled += task.split('"type":"settled"').length - 1
      if (settled < workers.length) return
      await jsonRpc(coordinationMcpUrl, 'tools/call', { name: 'stop', arguments: {} })
    }

    try {
      const executed = await supervisePursuit(
        testAgentProfile('usage-root', {
          prompt: { systemPrompt: 'Delegate twice, wait for both, then stop.' },
          tools: runtimeToolDeclarations('spawn_worker', 'stop'),
        }),
        'measure two workers exactly once',
        {
          pursuitId,
          runId,
          runDir,
          budget,
          perWorker,
          driveHarness,
          makeWorkerAgent: (profile: { name: string }) =>
            profile.name === 'reader'
              ? cachingLeaf('reader', 120, 80, 8, 0.002, 2_000)
              : cachingLeaf('writer', 60, 10, 5, 0.001),
        },
      )

      // Replay is the contract: rebuilding from the durable journal must produce the same tree.
      const replayed = projectPursuit(
        await new FileObserverJournal(executed.observerPath, pursuitId).read(),
      )
      expect(replayed).toEqual(executed.pursuit)

      const nodes = replayed.nodes.filter((node) => node.runId === runId)
      expect(nodes.map((node) => node.label).sort()).toEqual(['reader', 'writer'])
      expect(nodes.every((node) => node.status === 'done')).toBe(true)
      expect(nodes.every((node) => node.parentId === runId)).toBe(true)

      // Cache classes survive live -> storage -> replay; absence would silently become zero.
      const reader = nodes.find((node) => node.label === 'reader')
      expect(reader?.usage).toMatchObject({ input: 120, output: 20, cacheRead: 80, cacheWrite: 8 })
      expect(reader?.cost).toMatchObject({ usd: 0.002, usdKnown: true, provenance: 'reported' })
      expect(reader?.timing?.wallMs).toBeGreaterThanOrEqual(0)
      expect(reader?.timing?.settledAt).toBeGreaterThanOrEqual(reader?.timing?.startedAt ?? 0)

      // Each journal `progress` row is a durable append: the reader's 2,000 frames publish on a
      // leading-edge second per worker, not a row each, and its awaiting-result row stays (#2339).
      const rows = (await readFile(join(runDir, 'spawn-journal.jsonl'), 'utf8'))
        .split('\n')
        .filter((line) => line.includes('"kind":"progress"'))
        .map((line) => JSON.parse(line).event)
        .filter((event) => event.kind === 'progress')
      const drainedMs = (reader?.timing?.settledAt ?? 0) - (reader?.timing?.startedAt ?? 0)
      expect(rows.length).toBeLessThanOrEqual(2 * (2 + Math.ceil(drainedMs / 1_000)))
      expect(rows.filter((row) => row.awaitingResult !== undefined)).toHaveLength(1)

      const run = replayed.runs.find((candidate) => candidate.runId === runId)
      const totals = run?.totals
      expect(totals).toBeDefined()
      if (!totals) throw new Error('unreachable')

      // Each worker's model call is counted once: the inclusive total equals the two settlements.
      expect(totals.inclusive.tokens.input).toBe(180)
      expect(totals.inclusive.tokens.output).toBe(40)
      expect(totals.inclusive.usd).toBeCloseTo(0.003, 10)

      // Exclusive shares telescope back to the inclusive total.
      const exclusive = Object.values(totals.exclusiveByNode)
      expect(exclusive.reduce((sum, share) => sum + share.tokens.input, 0)).toBe(
        totals.inclusive.tokens.input,
      )
      expect(exclusive.reduce((sum, share) => sum + share.tokens.output, 0)).toBe(
        totals.inclusive.tokens.output,
      )
      expect(exclusive.reduce((sum, share) => sum + share.usd, 0)).toBeCloseTo(
        totals.inclusive.usd,
        10,
      )
      expect(run?.spendGaps).toBeUndefined()
    } finally {
      await rm(runDir, { recursive: true, force: true })
    }
  })
  it('charges nested leads with their own turns exactly as the settle record does', async () => {
    const runDir = await mkdtemp(join(tmpdir(), 'pursuit-nested-'))
    const identity = { pursuitId: 'pursuit:nested-usage', runId: 'run:nested-usage:1' }
    // One metered turn per level: the root, the lead it hires, and the lead that one hires.
    const turns = [
      { input: 1_000, output: 100, usd: 0.01 },
      { input: 700, output: 70, usd: 0.007 },
      { input: 300, output: 30, usd: 0.003 },
    ]
    const leads = ['lead', 'sub-lead']
    const resolveDriveHarness = ({ depth }: DriveHarnessOwnerContext): DriveHarness => {
      let drives = 0
      return async ({ coordinationMcpUrl, scope }) => {
        drives += 1
        if (drives > 1) return
        const { usd, ...tokens } = turns[depth]!
        await scope.meter({ iterations: 1, tokens, usd, ms: 1 })
        const label = leads[depth]
        if (label === undefined) return
        await jsonRpc(coordinationMcpUrl, 'tools/call', {
          name: 'spawn_worker',
          arguments: {
            profile: testAgentProfile(label, {
              tools: runtimeToolDeclarations('spawn_worker', 'stop'),
            }),
            task: `lead as ${label}`,
            label,
          },
        })
      }
    }
    try {
      const executed = await supervisePursuit(
        testAgentProfile('nested-root', {
          prompt: { systemPrompt: 'Delegate once, wait, then stop.' },
          tools: runtimeToolDeclarations('spawn_worker', 'stop'),
        }),
        'measure two nested leads exactly once',
        {
          ...identity,
          runDir,
          budget,
          perWorker: { maxIterations: 40, maxTokens: 10_000 },
          resolveDriveHarness,
          backend: {
            backend: 'router',
            routerBaseUrl: 'http://unused.invalid',
            routerKey: 'unused',
            model: 'unused/model',
          },
        },
      )
      const records = await new FileObserverJournal(
        executed.observerPath,
        identity.pursuitId,
      ).read()
      const pursuit = projectPursuit(records)
      const { result } = executed
      expect(result.spentTotal.tokens).toMatchObject({ input: 2_000, output: 200 })

      const total = pursuit.runs.find((run) => run.runId === identity.runId)?.totals.inclusive
      expect(total?.tokens).toMatchObject({ input: 2_000, output: 200 })
      expect(total?.usd).toBeCloseTo(result.spentTotal.usd, 10)

      const lead = pursuit.nodes.find((node) => node.label === 'lead')!
      const subLead = pursuit.nodes.find((node) => node.label === 'sub-lead')!
      const settledLead = result.tree.nodes.find((node) => node.id === lead.id)
      expect(lead.usage).toMatchObject({ input: 1_000, output: 100 })
      expect(settledLead?.spent.tokens).toMatchObject({ input: 1_000, output: 100 })
      expect(subLead.usage).toMatchObject({ input: 300, output: 30 })
      expect([lead.turnCount, subLead.turnCount]).toEqual([1, 1])
      // Each driver's own turns are counted once over the nodes, however deep the team goes.
      expect(lead.ownInference?.tokens).toMatchObject({ input: 700, output: 70 })
      expect(subLead.ownInference?.tokens).toMatchObject({ input: 300, output: 30 })

      // A process killed before either lead settled leaves this prefix. The same turns are charged.
      const killed = projectPursuit(
        records.slice(
          0,
          records.findIndex((record) => record.event?.target === 'agent.child'),
        ),
      )
      expect(killed.nodes.find((node) => node.id === lead.id)).toMatchObject({
        status: 'running',
        usage: { input: 1_000, output: 100 },
      })
    } finally {
      await rm(runDir, { recursive: true, force: true })
    }
  })
})
