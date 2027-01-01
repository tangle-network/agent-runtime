import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineAgentProfilePublicConfig } from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import { FileObserverJournal } from '../../src/durable/observer-journal'
import { projectPursuit } from '../../src/durable/observer-projection'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { createExecutor, createSupervisor, resolveSandboxClient } from '../../src/runtime'
import { driverChild } from '../../src/runtime/supervise/driver-executor'
import { finalizeBestDelivered } from '../../src/runtime/supervise/finalizer'
import { RetainedExecutionPendingError } from '../../src/runtime/supervise/retained-executor'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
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
  Scope,
  Settled,
  Spend,
  UsageEvent,
} from '../../src/runtime/supervise/types'
import { zeroSpend } from '../../src/runtime/util'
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

const inputTokens = (input: number): Spend => ({ ...zeroSpend(), tokens: { input, output: 0 } })

/** A worker whose usage arrives over HTTP. `/lost` answers a count, then the connection drops
 *  before the result, which leaves the worker retained pending with that count as its floor. */
function httpLeaf(name: string, url: string, usd: number | 'unknown' = 0): Agent<unknown, unknown> {
  let spent = zeroSpend()
  const executor: Executor<unknown> = {
    runtime: 'http-test-worker',
    async execute(): Promise<ExecutorResult<unknown>> {
      const response = await fetch(`${url}/${name}`)
      try {
        for await (const chunk of response.body!) {
          spent = inputTokens(Number(new TextDecoder().decode(chunk)))
          await fetch(`${url}/read/${name}`)
        }
      } catch (error) {
        throw new RetainedExecutionPendingError(error, 'transport')
      }
      spent = { ...spent, ...(usd === 'unknown' ? { usdKnown: false } : { usd }) }
      return { outRef: `http:${name}`, out: name, verdict: { valid: true, score: 1 }, spent }
    },
    accounting: () => ({ reported: spent, reservation: spent }),
    teardown: async () => ({ destroyed: true }),
  }
  const spec: AgentSpec = { profile: testAgentProfile(name), harness: null, executor }
  return { name, act: async () => name, executorSpec: spec } as Agent<unknown, unknown> & {
    executorSpec: AgentSpec
  }
}

/** Serves `httpLeaf`: `/counted` answers whole, `/lost` drops once its count has been read. */
async function usageServer(): Promise<{ server: Server; url: string }> {
  let held: ServerResponse | undefined
  const server = createServer((request, response) => {
    if (request.url === '/counted') response.end('5000')
    else if (request.url === '/lost') {
      held = response
      response.write('60')
    } else {
      // The client has read the count, so the drop loses only the result.
      if (request.url === '/read/lost') held?.destroy()
      response.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

async function hire(
  scope: Scope<unknown>,
  agent: Agent<unknown, unknown>,
  label: string,
  limits: Budget,
): Promise<Settled<unknown> | null> {
  const child = scope.spawn(agent, null, { label, budget: limits })
  if (!child.ok) throw new Error(child.reason)
  return await scope.next()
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
      expect(total?.tokensKnown).not.toBe(false)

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
        usage: { input: 1_000, output: 100, tokensKnown: false },
      })
    } finally {
      await rm(runDir, { recursive: true, force: true })
    }
  })

  it('says at any depth what a node and its team used, and which figure is only a floor', async () => {
    const runDir = await mkdtemp(join(tmpdir(), 'pursuit-floor-'))
    const { server, url } = await usageServer()
    const context = createFileRunContext(runDir, { withDriver: true })
    const observer = new FileObserverJournal(join(runDir, 'observer.jsonl'), 'pursuit:floor')
    // A share of what the hirer has left: a lead cannot give away tokens that it has used.
    const run = (scope: Scope<unknown>, agent: Agent<unknown, unknown>, label: string) =>
      hire(scope, agent, label, { maxTokens: Math.floor(scope.budget.tokensLeft / 2) })
    const lead = (name: string, act: (scope: Scope<unknown>) => Promise<unknown>) =>
      driverChild(
        testAgentProfile(name),
        { name, act: (_task, scope) => act(scope) },
        context.journal,
      )
    const subLead = lead('sub-lead', async (scope) => {
      // The provider was never asked: an attempt, not a turn.
      await scope.meter(zeroSpend(), { telemetry: 'known-zero-before-dispatch' })
      await scope.meter(inputTokens(300))
      await run(scope, httpLeaf('counted', url), 'counted')
      return 'sub-lead'
    })
    try {
      const result = await createSupervisor<unknown, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            await scope.meter(inputTokens(1_000))
            const settled = await run(
              scope,
              lead('lead', async (team) => {
                await team.meter(inputTokens(700))
                await run(team, subLead, 'sub-lead')
                expect(await run(team, httpLeaf('lost', url), 'lost')).toMatchObject({
                  kind: 'down',
                  retainedExecution: 'pending',
                })
                return 'lead'
              }),
              'lead',
            )
            // A live run does settle a lead as done above a worker nobody has a result from.
            expect(settled?.kind).toBe('done')
            return 'root'
          },
        },
        null,
        {
          ...context,
          resume: false,
          runId: 'team',
          budget: { maxTokens: 100_000 },
          maxDepth: 4,
          hooks: observer.hooks(),
        },
      )
      const records = await observer.read()
      /** Each node's own turns, its team's tokens, its share of the run, and what is a floor. */
      const read = (history: typeof records) => {
        const { nodes, runs } = projectPursuit(history)
        const { totals, spendGaps } = runs.find((entry) => entry.runId === 'team')!
        const shares = Object.values(totals.exclusiveByNode).map((share) => share.tokens.input)
        // Every turn is in exactly one share.
        expect(shares.reduce((sum, share) => sum + share, 0)).toBe(totals.inclusive.tokens.input)
        const rows = nodes.map(({ id, label, ownInference, usage }) => [
          label,
          [
            ownInference?.tokens.input,
            usage?.input,
            usage?.tokensKnown,
            totals.exclusiveByNode[id]?.tokens.input,
          ],
        ])
        return {
          ...Object.fromEntries(rows),
          run: totals.inclusive.tokens.input,
          open: spendGaps?.map((gap) => `${gap.label} ${gap.kind}`),
        }
      }
      const settledAt = (label: string) => {
        const { id } = projectPursuit(records).nodes.find((node) => node.label === label)!
        return records.findIndex(({ event }) => {
          const payload = event?.payload as { childId?: string } | undefined
          return event?.target === 'agent.child' && payload?.childId === id
        })
      }

      // Killed before the sub-lead settled: its finished worker is in both leads, as a floor.
      expect(read(records.slice(0, settledAt('sub-lead')))).toEqual({
        lead: [700, 6_000, false, 700],
        'sub-lead': [300, 5_300, false, 300],
        counted: [undefined, 5_000, true, 5_000],
        run: 7_000,
        open: ['lead never-settled', 'sub-lead never-settled'],
      })
      const whole = {
        lead: [700, 6_060, false, 700],
        'sub-lead': [300, 5_300, true, 300],
        counted: [undefined, 5_000, true, 5_000],
        lost: [undefined, 60, false, 60],
        run: 7_060,
      }
      expect(read(records.slice(0, settledAt('lead')))).toEqual({
        ...whole,
        open: ['lead never-settled', 'lost unreported'],
      })
      // Settling the lead does not turn its floor into a total.
      expect(read(records)).toEqual({ ...whole, open: ['lost unreported'] })

      // The settle record holds the pending worker's floor too, and agrees node by node.
      expect(result.spentTotal).toMatchObject({ tokens: { input: 7_060 }, tokensKnown: false })
      const sealed = Object.fromEntries(
        result.tree.nodes.map((node) => [
          node.label,
          [node.spent.tokens.input, node.ownSpent?.tokens.input],
        ]),
      )
      expect(sealed).toEqual({
        lead: [6_060, 700],
        'sub-lead': [5_300, 300],
        counted: [5_000, 5_000],
        lost: [60, 60],
      })
      const leads = projectPursuit(records).nodes.filter((node) => node.label?.endsWith('lead'))
      expect(leads.map((node) => node.turnCount)).toEqual([1, 1])
    } finally {
      server.close()
      server.closeAllConnections()
      await rm(runDir, { recursive: true, force: true })
    }
  })

  it("keeps a lead's answer above a worker nobody can price, and funds nothing more", async () => {
    const runDir = await mkdtemp(join(tmpdir(), 'pursuit-unpriced-'))
    const { server, url } = await usageServer()
    const context = createFileRunContext(runDir, { withDriver: true })
    let answered: Settled<unknown> | null = null
    let next: ReturnType<Scope<unknown>['spawn']> | undefined
    let told: unknown
    try {
      const result = await createSupervisor<unknown, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            const act = async (_brief: unknown, team: Scope<unknown>) => {
              await hire(team, httpLeaf('counted', url, 2.5), 'counted', { maxUsd: 5 })
              await hire(team, httpLeaf('lost', url), 'lost', { maxUsd: 1 })
              return 'the answer'
            }
            const lead = driverChild(
              testAgentProfile('lead'),
              { name: 'lead', act },
              context.journal,
            )
            answered = await hire(scope, lead, 'lead', { maxUsd: 10 })
            next = scope.spawn(httpLeaf('counted', url), null, {
              label: 'next',
              budget: { maxUsd: 1 },
            })
            const { tools } = createCoordinationTools({
              scope,
              blobs: context.blobs,
              makeWorkerAgent: () => httpLeaf('counted', url),
              perWorker: { maxIterations: 1 },
            })
            const tool = tools.find(({ name }) => name === 'spawn_worker')!
            expect(JSON.stringify(tool.inputSchema)).toContain('This run has a dollar limit.')
            told = await tool.handler({ profile: testAgentProfile('counted'), task: 'Count.' })
            if (answered?.kind !== 'done') return undefined
            const { kind: status, verdict, outRef } = answered
            return await finalizeBestDelivered(
              [{ status, valid: verdict?.valid, outRef }],
              context.blobs,
            )
          },
        },
        null,
        { ...context, resume: false, runId: 'unpriced', budget: { maxUsd: 20 }, maxDepth: 4 },
      )
      const settled = answered as Settled<unknown> | null
      expect(settled?.kind === 'down' ? settled.reason : settled?.kind).toBe('done')
      expect(result).toMatchObject({
        kind: 'winner',
        out: 'the answer',
        spentTotal: { tokens: { input: 5_060 }, usd: 2.5, tokensKnown: false, usdKnown: false },
      })
      // The unknown price still closes the limit to new work.
      expect(next).toMatchObject({
        ok: false,
        reason: 'budget-exhausted',
        shortfalls: [{ channel: 'usd', closedByUnknownSpend: true }],
      })
      // The manager reads the way out, which is no larger dollar limit.
      expect(told).toMatchObject({
        error: 'budget-exhausted',
        reason: expect.stringMatching(
          /usd is closed.*re-run without `maxUsd`, with `maxIterations`/,
        ),
      })
    } finally {
      server.close()
      server.closeAllConnections()
      await rm(runDir, { recursive: true, force: true })
    }
  })

  it('lets a lead without a dollar limit hire nobody once the limit above it closes', async () => {
    const runDir = await mkdtemp(join(tmpdir(), 'pursuit-closed-above-'))
    const context = createFileRunContext(runDir, { withDriver: true })
    const agent = (name: string, act: Agent<unknown, unknown>['act']) =>
      driverChild(testAgentProfile(name), { name, act }, context.journal)
    let close!: () => void
    const closed = new Promise<void>((resolve) => {
      close = resolve
    })
    let late: ReturnType<Scope<unknown>['spawn']> | undefined
    try {
      const result = await createSupervisor<unknown, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            const helper = agent('late', async () => 'late')
            const lead = agent('lead', async (_brief, team) => {
              await closed
              late = team.spawn(helper, null, { label: 'late', budget: { maxIterations: 1 } })
              return 'the answer'
            })
            const hired = scope.spawn(lead, null, { label: 'lead', budget: { maxIterations: 9 } })
            expect(hired.ok).toBe(true)
            const unpriced = agent('unpriced', async (_brief, own) => {
              await own.meter({ ...zeroSpend(), usdKnown: false })
              return 'finished'
            })
            const first = await hire(scope, unpriced, 'unpriced', { maxIterations: 1 })
            expect(first).toMatchObject({ kind: 'done', out: 'finished' })
            expect(scope.budget).toMatchObject({ usdLeft: 0, usdKnown: false })
            close()
            const second = await scope.next()
            return second?.kind === 'done' ? second.out : undefined
          },
        },
        null,
        { ...context, resume: false, runId: 'closed-above', budget: { maxUsd: 20 }, maxDepth: 4 },
      )
      expect(late).toMatchObject({
        ok: false,
        reason: 'budget-exhausted',
        shortfalls: [{ channel: 'usd', closedByUnknownSpend: true }],
      })
      // The lead's own answer costs nothing more, so it stands.
      expect(result).toMatchObject({ kind: 'winner', out: 'the answer' })
    } finally {
      close()
      await rm(runDir, { recursive: true, force: true })
    }
  })

  // The lead has no dollar limit, and it is still running: only its worker has settled, into it.
  it.each([
    { cost: 'passes the limit', usd: 21, maxUsd: 20, why: '$21 is spent' },
    {
      cost: 'is unknown',
      usd: 'unknown',
      maxUsd: 20,
      why: 'work under it has no known dollar cost',
    },
    { cost: 'meets no limit', usd: 21, maxUsd: undefined, why: undefined },
  ] as const)(
    'counts what a running lead has spent against the limit above it: a cost that $cost',
    async ({ usd, maxUsd, why }) => {
      const runDir = await mkdtemp(join(tmpdir(), 'pursuit-live-limit-'))
      const { server, url } = await usageServer()
      const context = createFileRunContext(runDir, { withDriver: true })
      const limits: Budget = { maxIterations: 1 }
      const late: Array<ReturnType<Scope<unknown>['spawn']>> = []
      let stop: string | undefined
      let told: string | undefined
      let tried!: () => void
      const leadTried = new Promise<void>((resolve) => {
        tried = resolve
      })
      let release!: () => void
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      const lead = driverChild(
        testAgentProfile('lead'),
        {
          name: 'lead',
          async act(_brief, team) {
            const first = await hire(team, httpLeaf('counted', url, usd), 'first', limits)
            expect(first).toMatchObject({ kind: 'done', out: 'counted' })
            late.push(team.spawn(httpLeaf('counted', url), null, { label: 'late', budget: limits }))
            stop = team.budget.usdStop
            tried()
            await released
            return 'the answer'
          },
        },
        context.journal,
      )
      try {
        const result = await createSupervisor<unknown, unknown>().run(
          {
            name: 'root',
            async act(_task, scope) {
              const hired = scope.spawn(lead, null, { label: 'lead', budget: { maxIterations: 9 } })
              expect(hired.ok).toBe(true)
              await leadTried
              const beside = httpLeaf('counted', url)
              late.push(scope.spawn(beside, null, { label: 'beside', budget: limits }))
              release()
              let answer: unknown
              for (let next = await scope.next(); next !== null; next = await scope.next()) {
                if (next.kind !== 'done' || next.out !== 'the answer') continue
                answer = next.out
                told = next.subtree?.dollarLimit
              }
              return answer
            },
          },
          null,
          {
            ...context,
            resume: false,
            runId: 'live-limit',
            budget: { maxIterations: 100, ...(maxUsd === undefined ? {} : { maxUsd }) },
            maxDepth: 4,
          },
        )
        expect(result).toMatchObject({ kind: 'winner', out: 'the answer' })
        if (why === undefined) {
          expect(late).toMatchObject([{ ok: true }, { ok: true }])
          expect(stop).toBeUndefined()
          expect(told).toBeUndefined()
          return
        }
        // Neither the lead nor the run above it starts anything more.
        const shortfalls = [{ channel: 'usd', free: 0 }]
        const refused = { ok: false, reason: 'budget-exhausted', shortfalls }
        expect(late).toMatchObject([refused, refused])
        expect(stop).toContain(`the run's dollar limit of $20 is closed: ${why}`)
        // The lead's own lead reads it beside an answer that looks complete.
        expect(told).toBe(stop)
      } finally {
        release()
        server.close()
        server.closeAllConnections()
        await rm(runDir, { recursive: true, force: true })
      }
    },
  )

  // A worker takes two turns: a tool call, then its answer. Each entry is the Router's bill for one
  // turn, `unbilled` a reply without a cost, and `refused` an HTTP 400 that ends the worker's round.
  it.each([
    {
      stops: 'a turn it did not bill',
      maxIterations: 1,
      bills: [0.25, 0.5, 0.25, 0.5, 0.25, 'unbilled'],
      known: [true, true, false, 'budget-exhausted'],
      usd: 1.75,
    },
    {
      stops: 'a worker that failed after it was billed',
      maxIterations: 1,
      bills: [0.25, 'refused'],
      known: [false, 'budget-exhausted'],
      usd: 0.25,
    },
    {
      stops: 'a round that failed after it was billed',
      maxIterations: 2,
      bills: [0.25, 'refused', 0.25, 0.5],
      known: [false, 'budget-exhausted'],
      usd: 1,
    },
  ])('counts the bill of a same-host worker, and closes the limit at $stops', async (row) => {
    const runDir = await mkdtemp(join(tmpdir(), 'pursuit-local-bill-'))
    const profile = testAgentProfile('local-worker', {
      mcp: {
        greeter: {
          transport: 'stdio',
          command: 'node',
          args: [
            defineAgentProfilePublicConfig(
              fileURLToPath(new URL('../fixtures/stdio-mcp-server.cjs', import.meta.url)),
            ),
          ],
        },
      },
    })
    const greet = { name: 'greeter__hello', arguments: '{}' }
    let replies = 0
    const server = createServer((_request, response) => {
      const bill = row.bills[replies]
      replies += 1
      if (bill === 'refused') {
        response.statusCode = 400
        response.end('{}')
        return
      }
      const asks = replies % 2 === 1
      const message = asks
        ? {
            content: null,
            tool_calls: [{ id: `call-${replies}`, type: 'function', function: greet }],
          }
        : { content: 'done' }
      const cost = typeof bill === 'number' ? { cost: bill } : {}
      const usage = { prompt_tokens: 10, completion_tokens: 2, ...cost }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ model: 'offline-test-model', choices: [{ message }], usage }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const sandboxClient = resolveSandboxClient({
      backend: 'local',
      local: {
        router: { baseUrl, key: 'unused' },
        profile,
        profileSecurityPolicy: { allowLocalMcp: true, allowHooks: false, allowedMcpHosts: [] },
      },
    })
    const { maxIterations } = row
    const executorFactory = createExecutor({ backend: 'sandbox', sandboxClient, maxIterations })
    const executorSpec: AgentSpec = { profile, harness: 'opencode', executorFactory }
    const worker = { name: 'local', act: async () => 'local', executorSpec }
    const known: unknown[] = []
    let stop: string | undefined
    try {
      const result = await createSupervisor<unknown, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            for (const label of row.known.keys()) {
              const hired = scope.spawn(worker, 'greet', {
                label: `worker-${label}`,
                budget: { maxIterations },
              })
              if (!hired.ok) {
                known.push(hired.reason)
                continue
              }
              // A failed worker's settlement carries no use; its row in the tree does.
              const settled = await scope.next()
              const row = scope.view.nodes.find(({ id }) => id === settled?.handle.id)
              known.push(row?.spent.usdKnown !== false)
            }
            stop = scope.budget.usdStop
            return 'root'
          },
        },
        null,
        {
          ...createFileRunContext(runDir),
          resume: false,
          runId: 'local-bill',
          budget: { maxIterations: 100, maxUsd: 10 },
        },
      )
      expect(known).toEqual(row.known)
      expect(replies).toBe(row.bills.length)
      expect(stop).toContain(
        "the run's dollar limit of $10 is closed: work under it has no known dollar cost",
      )
      expect(result.spentTotal).toMatchObject({ usd: row.usd, usdKnown: false })
    } finally {
      server.close()
      server.closeAllConnections()
      await rm(runDir, { recursive: true, force: true })
    }
  })
})
