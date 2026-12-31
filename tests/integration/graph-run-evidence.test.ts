// `runEvidence` over a directory `superviseGraphPursuit` wrote; `setGraphStrings` over each prompt shape.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { describe, expect, it, onTestFinished } from 'vitest'
import { parse } from 'yaml'
import {
  durableRunToolSpans,
  FileObserverJournal,
  projectPursuit,
  runEvidence,
  superviseGraphPursuit,
} from '../../src/durable'
import type { MakeWorkerAgent } from '../../src/mcp/tools/coordination-contracts'
import { readGraphStrings, setGraphStrings } from '../../src/runtime'
import type { UsageEvent } from '../../src/runtime/supervise/types'
import { flowPipelineGraph } from '../helpers/durability/flow-conformance-graph'

const RED = '\x1b[31m'
const leaf: MakeWorkerAgent = (profile, context) => {
  const from = (context?.task as { from?: { result: { text: string } } } | undefined)?.from
  const out = {
    text: 'draft',
    notes: 'n'.repeat(1_000),
    ...(from && { published: from.result.text }),
  }
  const cmd = (n: number) => `${RED}step ${n} ${'a'.repeat(400)}`
  const p = (progress: unknown) => ({ kind: 'progress', progress }) as UsageEvent
  const execute = async function* () {
    yield p({ kind: 'text_delta', text: 'before tools' })
    for (const n of [1, 2, 3, 4]) {
      yield p({ kind: 'tool_call', toolName: `Bash${n}`, args: { command: cmd(n) } })
      yield p({
        kind: 'tool_result',
        toolName: `Bash${n}`,
        status: 'ok',
        result: `step ${n} output`,
      })
    }
    yield p({ kind: 'text_delta', text: `${RED}Done\x1b[0m ${'m'.repeat(2_000)}` })
    yield { kind: 'tokens', input: 50, output: 7 } as UsageEvent
  }
  const spent = { iterations: 1, tokens: { input: 50, output: 7 }, usd: 0, ms: 0 }
  const artifact = { outRef: 'x', out, verdict: { valid: true, score: 1 }, spent }
  const teardown = async () => ({ destroyed: true })
  const executor = { runtime: 'test', execute, teardown, resultArtifact: () => artifact }
  const executorSpec = { profile, harness: null, executor }
  return { name: profile.name, act: async () => undefined, executorSpec } as never
}

describe('runEvidence', () => {
  it('retains canonical nested and resumed usage, including unknown subtotals and measured zero', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'run-evidence-accounting-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const journal = new FileObserverJournal(join(dir, 'observer.jsonl'), 'accounting')
    let sequence = 0
    const append = (
      target: 'agent.spawn' | 'agent.child' | 'agent.turn' | 'agent.run',
      parentId: string,
      payload: Record<string, unknown>,
      phase: 'before' | 'after' = 'after',
    ) =>
      journal.appendEvent({
        id: `event-${++sequence}`,
        pursuitId: 'accounting',
        runId: 'root',
        target,
        phase,
        timestamp: sequence,
        parentId,
        payload,
      })
    const partial = {
      iterations: 1,
      tokens: { input: 7, output: 3, freshInput: 4, cacheRead: 3, cacheWrite: 0 },
      tokensKnown: false,
      usd: 0,
      usdKnown: false,
      ms: 1,
    }
    const metered = { iterations: 1, tokens: { input: 5, output: 1 }, usd: 0, ms: 1 }
    await append('agent.run', 'root', {}, 'before')
    for (const [childId, parentId] of [
      ['manager', 'root'],
      ['leaf', 'manager'],
      ['zero', 'root'],
      ['live', 'root'],
    ]) {
      await append('agent.spawn', parentId!, { childId })
    }
    await append('agent.child', 'manager', { childId: 'leaf', status: 'down', spent: partial })
    await append('agent.child', 'root', {
      childId: 'manager',
      status: 'down',
      retainedExecution: 'pending',
      settledAt: sequence,
      spent: partial,
      metered,
    })
    await append('agent.child', 'root', {
      childId: 'zero',
      status: 'done',
      spent: { iterations: 0, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
    })
    await append('agent.turn', 'live', {
      spend: {
        iterations: 1,
        tokens: { input: 2, output: 1, freshInput: 0, cacheRead: 2, cacheWrite: 0 },
        usd: 0,
        ms: 1,
      },
    })

    const before = await runEvidence(dir)
    expect(before.nodes.find((node) => node.id === 'manager')).toMatchObject({
      outcome: 'down',
      tokens: {
        input: 12,
        output: 4,
        tokensKnown: false,
        freshInput: 4,
        cacheRead: 3,
        cacheWrite: 0,
        cacheBreakdownKnown: false,
      },
    })
    expect(before.nodes.find((node) => node.id === 'zero')?.tokens).toEqual({ input: 0, output: 0 })
    expect(before.nodes.find((node) => node.id === 'live')?.tokens).toEqual({
      input: 2,
      output: 1,
      // It has not settled, so its count can still grow.
      tokensKnown: false,
      freshInput: 0,
      cacheRead: 2,
      cacheWrite: 0,
    })
    await append('agent.run', 'root', {}, 'before')
    await append('agent.child', 'root', {
      childId: 'manager',
      status: 'down',
      retainedExecution: 'released',
      spent: partial,
    })
    const after = await runEvidence(dir)
    const manager = after.nodes.find((node) => node.id === 'manager')!
    expect(manager.outcome).toBe('down')
    expect(manager.tokens).toEqual(before.nodes.find((node) => node.id === 'manager')?.tokens)
    const projection = projectPursuit(await journal.read())
    expect(projection.runs[0]?.resumeCount).toBe(1)
    for (const node of after.nodes) {
      expect(projection.nodes.find((entry) => entry.id === node.id)?.usage).toMatchObject({
        ...node.tokens,
        tokensKnown: node.tokens?.tokensKnown !== false,
      })
    }
    expect(after).toStrictEqual(JSON.parse(JSON.stringify(after)))
    expect(() => canonicalCandidateDigest(after)).not.toThrow()
  })

  it('keeps failed evidence canonical JSON without inventing output or usage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'run-evidence-failed-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const journal = new FileObserverJournal(join(dir, 'observer.jsonl'), 'failed')
    const identity = { pursuitId: 'failed', runId: 'failed', phase: 'after' as const, timestamp: 1 }
    await journal.appendEvent({
      ...identity,
      id: 'spawn',
      target: 'agent.spawn',
      payload: { childId: 'worker' },
    })
    await journal.appendEvent({
      ...identity,
      id: 'failed',
      target: 'agent.child',
      payload: { childId: 'worker', status: 'down', reason: 'provider unavailable' },
    })
    const evidence = await runEvidence(dir)
    expect(evidence.nodes.length).toBeGreaterThan(0)
    expect(evidence.nodes.some((node) => node.settled === undefined)).toBe(true)
    expect(evidence.nodes.some((node) => node.tokens === undefined)).toBe(true)
    expect(evidence.nodes[0]).toEqual({
      id: 'worker',
      outcome: 'down',
      toolCalls: [],
      message: '',
    })
    expect(evidence).toStrictEqual(JSON.parse(JSON.stringify(evidence)))
    expect(() => canonicalCandidateDigest(evidence)).not.toThrow()
  })

  it('bounds each node of a written run, strips ANSI and caps the serialized result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'run-evidence-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const perWorker = { maxIterations: 10, maxTokens: 100_000 }
    const run = { pursuitId: 'e', runId: 'e', runDir: dir, workerSlots: 1, perWorker }
    await superviseGraphPursuit(flowPipelineGraph(), { ...run, makeLeafAgent: leaf })
    const evidence = await runEvidence(dir)
    expect(JSON.stringify(evidence)).not.toContain('\\u001b')
    const outcomes = evidence.nodes.map((node) => `${node.node}:${node.outcome}`)
    expect(outcomes).toEqual(['draft:done', 'edit:done', 'publish:done'])
    const spans = await durableRunToolSpans(dir)
    for (const node of evidence.nodes) {
      const workerTools = spans.filter(
        (span) => span.runId === node.id && span.toolName.startsWith('Bash'),
      )
      expect(workerTools.map((span) => span.result)).toEqual([
        'step 1 output',
        'step 2 output',
        'step 3 output',
        'step 4 output',
      ])
      for (const span of workerTools) {
        expect(span.attributes?.workerLabel).toBe(node.node)
        expect(span.attributes?.profileDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
      }
      expect(node.toolCalls.map((call) => call.name)).toEqual(['Bash2', 'Bash3', 'Bash4'])
      expect(node.toolCalls[0]?.args).toMatch(/^\{"command":"step 2 a{130}…$/)
      expect(node.message).toMatch(/^Done m{794}…$/)
      expect(node.settled!.length).toBeLessThanOrEqual(600)
      expect(node.tokens).toMatchObject({ input: 50, output: 7 })
    }
    expect(evidence.truncated).toBe(true)
    const narrow = await runEvidence(dir, { toolCalls: 1, toolCallChars: 20, messageChars: 10 })
    expect(narrow.nodes[0]?.toolCalls).toEqual([{ name: 'Bash4', args: '{"command":"step 4 …' }])
    expect(narrow.nodes[0]?.message).toBe('Done mmmm…')
    for (const totalChars of [2_000, 400, 10]) {
      const capped = await runEvidence(dir, { totalChars })
      expect(capped.truncated).toBe(true)
      expect(JSON.stringify(capped).length).toBeLessThanOrEqual(Math.max(totalChars, 30))
    }
  })
})

const GRAPH = `nodes:
  - id: flow
    profile: { prompt: { systemPrompt: "it's \\"quoted\\"" }, name: flow }
  - id: folded
    profile:
      prompt:
        systemPrompt: >-
          folded line one
          folded line two
      name: folded
  - id: literal
    profile:
      prompt:
        systemPrompt: |
          literal line
            indented
      name: literal
  - id: append
    profile: { prompt: { appendSystemPrompt: plain words }, name: append }
  - id: anchor
    profile: { prompt: { systemPrompt: &shared shared words }, name: anchor }
  - id: alias
    profile: { prompt: { systemPrompt: *shared }, name: alias }
`
const masked = (text: string) => JSON.stringify(parse(text), (k, v) => (/Prompt$/.test(k) ? '' : v))

describe('setGraphStrings', () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal `${…}` is the hostile part.
  const hostile = 'He said "stop": ${params.x}\nnext: line\n  - not a list # nor a comment \\ end'

  it('rewrites flow, >-, | and appendSystemPrompt strings and nothing else', () => {
    const before = readGraphStrings(GRAPH)
    expect(Object.keys(before)).toEqual(['flow', 'folded', 'literal', 'append'])
    const map = Object.fromEntries(Object.keys(before).map((id) => [id, `${hostile} ${id}`]))
    const next = setGraphStrings(GRAPH, map)
    expect(readGraphStrings(next)).toEqual(map)
    expect(masked(next)).toEqual(masked(GRAPH))
    expect(next.split('\n').filter((line) => !GRAPH.includes(line))).toHaveLength(4)
    const one = setGraphStrings(GRAPH, { literal: hostile })
    expect(readGraphStrings(one)).toEqual({ ...before, literal: hostile })
  })

  it('changes one portable instruction in place and leaves shared and ambiguous lists alone', () => {
    const source = `nodes:
  - id: example
    profile:
      permissions: { "*": deny }
      prompt:
        instructions:
          - >-
            Find a failing call.
  - id: related
    profile: { prompt: { instructions: &other [Unrelated] } }
  - id: copied
    profile: { prompt: { instructions: *other } }
  - id: multiple
    profile: { prompt: { instructions: [One, Two] } }
  - id: preferred
    profile: { prompt: { appendSystemPrompt: Add, instructions: [Keep] } }
`
    expect(readGraphStrings(source)).toEqual({ example: 'Find a failing call.', preferred: 'Add' })
    const next = setGraphStrings(source, { example: hostile })
    expect(next).toBe(
      source.replace('>-\n            Find a failing call.', JSON.stringify(hostile)),
    )
    expect(readGraphStrings(next)).toEqual({ example: hostile, preferred: 'Add' })
    for (const id of ['related', 'copied', 'multiple'])
      expect(() => setGraphStrings(source, { [id]: hostile })).toThrow(/unshared/)
  })

  it('refuses an anchored or aliased prompt and a node with no prompt', () => {
    expect(() => setGraphStrings(GRAPH, { anchor: 'x' })).toThrow(/unshared/)
    expect(() => setGraphStrings(GRAPH, { alias: 'x' })).toThrow(/unshared/)
    expect(() => setGraphStrings(GRAPH, { nobody: 'x' })).toThrow(/of its own/)
  })
})
