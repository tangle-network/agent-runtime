import {
  type AnalystFinding,
  AnalystRegistry,
  type AnalystRunInputs,
  type AnalystRunResult,
} from '@tangle-network/agent-eval'
import { describe, expect, it, vi } from 'vitest'
import type {
  AnalystRegistryLike,
  FindingsStoreLike,
  KnowledgeProposalSource,
} from '../src/analyst-loop'
import { runAnalystLoop } from '../src/analyst-loop'
import type { AnalystLoopEvent } from '../src/analyst-loop/types'

function f(id: string, analystId: string, partial: Partial<AnalystFinding> = {}): AnalystFinding {
  return {
    schema_version: '1.0.0',
    finding_id: id,
    analyst_id: analystId,
    produced_at: '2026-05-19T00:00:00Z',
    area: analystId,
    severity: 'high',
    claim: `${id}-claim`,
    confidence: 0.9,
    evidence_refs: [],
    ...partial,
  }
}

function inMemoryStore(): FindingsStoreLike & {
  rows: Array<AnalystFinding & { run_id: string }>
} {
  const rows: Array<AnalystFinding & { run_id: string }> = []
  return {
    rows,
    loadAll: () => rows,
    loadRun: (runId) => rows.filter((r) => r.run_id === runId),
    append: async (runId, findings) => {
      for (const f of findings) rows.push({ ...f, run_id: runId })
    },
  }
}

function stubRegistry(
  result: Pick<AnalystRunResult, 'findings'> & Partial<AnalystRunResult>,
  ids: string[],
): AnalystRegistryLike & { lastOpts: unknown } {
  const stub = {
    lastOpts: undefined as unknown,
    list: () => ids.map((id) => ({ id })),
    run: vi.fn(async (runId: string, _inputs: AnalystRunInputs, opts?: unknown) => {
      stub.lastOpts = opts
      return {
        run_id: runId,
        correlation_id: 'corr',
        started_at: '2026-05-19T00:00:00Z',
        ended_at: '2026-05-19T00:00:01Z',
        per_analyst: ids.map((id) => ({
          analyst_id: id,
          status: 'ok' as const,
          findings_count: result.findings.filter((x) => x.analyst_id === id).length,
          latency_ms: 1,
          cost_usd: 0,
        })),
        total_cost_usd: 0,
        total_cost_provenance: { kind: 'observed' as const, usd: 0 },
        ...result,
      }
    }),
  }
  return stub as AnalystRegistryLike & { lastOpts: unknown }
}

async function captureSameRunUpstreamFindings(
  chainFindings?: boolean,
): Promise<{ seen: ReadonlyArray<AnalystFinding> | undefined }> {
  let seen: ReadonlyArray<AnalystFinding> | undefined
  const registry = new AnalystRegistry()
  registry.register({
    id: 'first',
    description: 'Produces the first diagnosis.',
    inputKind: 'custom',
    cost: { kind: 'deterministic' },
    version: '1',
    async analyze() {
      return [f('first-finding', 'first')]
    },
  })
  registry.register({
    id: 'second',
    description: 'Consumes an earlier diagnosis when chaining is enabled.',
    inputKind: 'custom',
    cost: { kind: 'deterministic' },
    version: '1',
    async analyze(_input, context) {
      seen = context.upstreamFindings
      return []
    },
  })

  await runAnalystLoop({
    runId: 'run-cur',
    registry,
    inputs: { custom: { first: true, second: true } },
    findingsStore: null,
    chainFindings,
    log: () => {},
  })

  return { seen }
}

describe('runAnalystLoop', () => {
  it('runs registry → persists findings → diffs against the auto-picked baseline', async () => {
    const store = inMemoryStore()
    await store.append('run-prev', [f('f-old', 'failure-mode')])
    const registry = stubRegistry(
      { findings: [f('f-new', 'failure-mode'), f('f-old', 'failure-mode')] },
      ['failure-mode'],
    )

    const out = await runAnalystLoop({
      runId: 'run-cur',
      registry,
      inputs: {},
      findingsStore: store,
      log: () => {},
    })

    expect(out.baselineRunId).toBe('run-prev')
    expect(out.diff?.appeared.map((d) => d.finding_id)).toEqual(['f-new'])
    expect(out.diff?.persisted.map((d) => d.finding_id)).toEqual(['f-old'])
    expect(
      store
        .loadRun('run-cur')
        .map((r) => r.finding_id)
        .sort(),
    ).toEqual(['f-new', 'f-old'])
  })

  it('forwards prior findings via per-kind strategy by default', async () => {
    const store = inMemoryStore()
    await store.append('run-prev', [f('f-old', 'failure-mode'), f('g-old', 'knowledge-gap')])
    const registry = stubRegistry({ findings: [] }, ['failure-mode', 'knowledge-gap'])

    await runAnalystLoop({
      runId: 'run-cur',
      registry,
      inputs: {},
      findingsStore: store,
      log: () => {},
    })

    const opts = registry.lastOpts as { priorFindings: ReadonlyArray<AnalystFinding> }
    expect(opts.priorFindings.map((f) => f.finding_id).sort()).toEqual(['f-old', 'g-old'])
  })

  it('passes earlier same-run findings to later analysts when chaining is enabled', async () => {
    const { seen } = await captureSameRunUpstreamFindings(true)

    expect(seen?.map((finding) => finding.finding_id)).toEqual(['first-finding'])
  })

  it('keeps same-run findings isolated by default', async () => {
    expect((await captureSameRunUpstreamFindings()).seen).toBeUndefined()
  })

  it('returns every knowledge proposal without applying customer state', async () => {
    const findings = [
      f('high', 'knowledge-gap', { confidence: 0.95, subject: 'agent-knowledge:wiki:x' }),
      f('low', 'knowledge-gap', { confidence: 0.6, subject: 'agent-knowledge:wiki:y' }),
    ]
    const registry = stubRegistry({ findings }, ['knowledge-gap'])
    const source: KnowledgeProposalSource = {
      proposeFromFindings: () => ({
        proposals: findings.map((f) => ({
          sourceFindingId: f.finding_id,
          path: `knowledge/${f.subject}.md`,
        })),
        skipped: 0,
        errors: [],
      }),
    }

    const out = await runAnalystLoop({
      runId: 'run-cur',
      registry,
      inputs: {},
      findingsStore: null,
      knowledgeProposalSource: source,
      log: () => {},
    })

    expect(out.knowledge?.proposals).toEqual([
      { sourceFindingId: 'high', path: 'knowledge/agent-knowledge:wiki:x.md' },
      { sourceFindingId: 'low', path: 'knowledge/agent-knowledge:wiki:y.md' },
    ])
  })
})

describe('runAnalystLoop onEvent', () => {
  it('emits baseline-resolved → findings-persisted → diff-computed → loop-completed for a clean run', async () => {
    const store = inMemoryStore()
    await store.append('run-prev', [f('f-old', 'failure-mode')])
    const registry = stubRegistry(
      { findings: [f('f-new', 'failure-mode'), f('f-old', 'failure-mode')] },
      ['failure-mode'],
    )
    const events: AnalystLoopEvent[] = []

    await runAnalystLoop({
      runId: 'run-cur',
      registry,
      inputs: {},
      findingsStore: store,
      onEvent: (ev) => {
        events.push(ev)
      },
      log: () => {},
    })

    const types = events.map((e) => e.type)
    expect(types).toEqual([
      'baseline-resolved',
      'findings-persisted',
      'diff-computed',
      'loop-completed',
    ])

    const baseline = events[0] as Extract<AnalystLoopEvent, { type: 'baseline-resolved' }>
    expect(baseline.baselineRunId).toBe('run-prev')
    expect(baseline.priorFindingCount).toBe(1)

    const persisted = events[1] as Extract<AnalystLoopEvent, { type: 'findings-persisted' }>
    expect(persisted.count).toBe(2)

    const diff = events[2] as Extract<AnalystLoopEvent, { type: 'diff-computed' }>
    expect(diff.baselineRunId).toBe('run-prev')
    expect(diff.appeared).toBe(1)
    expect(diff.persisted).toBe(1)

    const done = events[3] as Extract<AnalystLoopEvent, { type: 'loop-completed' }>
    expect(done.durationMs).toBeGreaterThanOrEqual(0)
    expect(done.runId).toBe('run-cur')
  })
})
