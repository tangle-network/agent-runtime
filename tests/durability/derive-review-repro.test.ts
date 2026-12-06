/**
 * Review reproductions for the derive ledger (PR #3025 head 87ba2b383). Each case asserts the
 * behavior the reviewer claims is a defect, so a green case confirms the finding and a red case
 * refutes it. Scratch branch only; never merged.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { contentAddress } from '../../src/durable/content-address'
import {
  type DerivationLedger,
  type DerivationOutcome,
  type DerivationRequest,
  derivationKey,
  openDerivationLedger,
} from '../../src/durable/derive'
import {
  createPostgresDerivationStore,
  createSqliteDerivationStore,
  type DerivationStore,
} from '../../src/durable/derive-store'
import type { WorkerSpawnContext } from '../../src/mcp/tools/coordination-contracts'
import { runSettledCommand } from '../../src/mcp/worktree-harness'
import { createPrivateCasArtifactPort } from '../../src/runtime/private-cas'
import { runGraph } from '../../src/runtime/supervise/graph'
import { loadGraphFile } from '../../src/runtime/supervise/graph-file'
import { graphFromStored } from '../../src/runtime/supervise/graph-registry'
import type { AgentSpec, ExecutorResult } from '../../src/runtime/supervise/types'
import { openPostgres, POSTGRES_URL } from '../helpers/durability/postgres-adapter'
import { openSql } from '../helpers/durability/sql-adapter'

vi.setConfig({ testTimeout: 120_000 })

const digest = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`
const CODE = digest('review repro v1')

interface Connected {
  readonly store: DerivationStore
  close(): Promise<void>
}

const backends: Array<{ name: string; skip: boolean; connect(root: string, prefix: string): Promise<Connected> }> = [
  {
    name: 'sqlite',
    skip: false,
    async connect(root, prefix) {
      const { database, adapter } = openSql(join(root, 'ledger.db'))
      return {
        store: await createSqliteDerivationStore(adapter, { tablePrefix: prefix }),
        close: async () => database.close(),
      }
    },
  },
  {
    name: 'postgres',
    skip: POSTGRES_URL === undefined,
    async connect(_root, prefix) {
      const connection = openPostgres(POSTGRES_URL as string)
      return {
        store: await createPostgresDerivationStore(connection.adapter, {
          tablePrefix: prefix,
          listen: connection.listen,
        }),
        close: () => connection.close(),
      }
    },
  },
]

for (const backend of backends) {
  describe.skipIf(backend.skip)(`derive review repro on ${backend.name}`, () => {
    let root: string
    const closers: Array<() => Promise<void>> = []
    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'derive-review-'))
    })
    afterAll(async () => {
      for (const close of closers.reverse()) await close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })
    async function open(count: number, options: Record<string, unknown> = {}) {
      const prefix = `r_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const objects = createPrivateCasArtifactPort(join(root, 'cas'), 'derive')
      const out: Array<{ ledger: DerivationLedger; store: DerivationStore }> = []
      for (let i = 0; i < count; i += 1) {
        const { store, close } = await backend.connect(root, prefix)
        const ledger = openDerivationLedger({
          store,
          objects,
          leaseMs: 15_000,
          heartbeatMs: 250,
          pollMs: 50,
          retry: { attempts: 3, baseMs: 5, maxMs: 20 },
          ...options,
        })
        closers.push(async () => {
          await ledger.close()
          await close()
        })
        out.push({ ledger, store })
      }
      return out
    }
    const request = (id: string, inputs: DerivationRequest['inputs']): DerivationRequest => ({
      transform: { id, codeDigest: CODE, kind: 'code' },
      inputs,
    })

    it('R1a: an object written by a failed attempt makes every retry under the claim fail', async () => {
      const [{ ledger, store }] = await open(1)
      const req = request('transcribe', [{ name: 'audio', digest: digest('audio') }])
      let tries = 0
      const outcome = await ledger!.derive(req, async ({ putObject }) => {
        tries += 1
        await putObject('raw.json', new TextEncoder().encode(`raw ${tries}`))
        if (tries === 1) throw new Error('provider 503 after the raw response was stored')
        return { result: { tries } }
      })
      console.log('R1a outcome', JSON.stringify(outcome))
      // The second and third attempts never reach the transform's work: putObject refuses.
      expect(tries).toBe(3)
      expect(outcome).toMatchObject({
        status: 'failed',
        sticky: false,
        failure: { kind: 'transient', attempts: 3 },
      })
      expect((outcome as { failure: { message: string } }).failure.message).toMatch(
        /already written/,
      )
      expect(await store!.read(ledger!.key(req))).toMatchObject({ state: 'open' })
    })

    it('R1b: an object from a failed attempt is published beside a later attempt result', async () => {
      const [{ ledger }] = await open(1)
      const req = request('extract', [{ name: 'doc', digest: digest('doc') }])
      let tries = 0
      const outcome = await ledger!.derive(req, async ({ putObject }) => {
        tries += 1
        if (tries === 1) {
          await putObject('partial.json', new TextEncoder().encode('half of attempt 1'))
          throw new Error('socket hang up')
        }
        return { result: { complete: true, tries } }
      })
      console.log('R1b outcome', JSON.stringify(outcome))
      if (outcome.status !== 'done') throw new Error(`expected done, got ${outcome.status}`)
      // Attempt 2 wrote no object, yet attempt 1's partial object is a visible output.
      expect(outcome.outputs.map((o) => o.name).sort()).toEqual(['partial.json', 'result'])
      expect(await ledger!.lineage.producersOf(digest('half of attempt 1'))).toEqual([outcome.key])
    })

    it('R2: lineage joins unrelated chains through a shared small result', async () => {
      const [{ ledger }] = await open(1)
      const sourceA = digest('principal A transcript')
      const sourceB = digest('principal B transcript')
      const step = async (id: string, inputs: DerivationRequest['inputs'], result: unknown) => {
        const out = await ledger!.derive(request(id, inputs), async () => ({
          result: result as never,
        }))
        if (out.status !== 'done') throw new Error(`${id} ${out.status}`)
        return out
      }
      // Both validators return the same small JSON, so their outputs share one digest.
      const validA = await step('validate-a', [{ name: 'in', digest: sourceA }], { ok: true })
      const validB = await step('validate-b', [{ name: 'in', digest: sourceB }], { ok: true })
      expect(validA.resultDigest).toBe(validB.resultDigest)
      const useB = await step('index-b', [{ name: 'verdict', digest: validB.resultDigest }], {
        indexed: 'b',
      })
      const descendantsOfA = await ledger!.lineage.descendantsOf(sourceA)
      const ancestorsOfUseB = await ledger!.lineage.ancestorsOf(useB.key)
      console.log('R2', JSON.stringify({ descendantsOfA, ancestorsOfUseB, validA: validA.key }))
      // index-b never read anything derived from principal A, yet A's closure contains it, and
      // index-b's ancestry contains A's validator.
      expect(descendantsOfA).toContain(useB.key)
      expect(ancestorsOfUseB).toContain(validA.key)
    })

    it('R3: a lost NOTIFY after a committed publish fails the derive call', async () => {
      const [{ store }] = await open(1)
      let notified = 0
      const flaky: DerivationStore = {
        ...store!,
        async publish(write) {
          const ok = await store!.publish(write)
          if (ok) {
            notified += 1
            throw new Error('NOTIFY: connection terminated')
          }
          return ok
        },
      }
      const ledger = openDerivationLedger({ store: flaky, leaseMs: 15_000, pollMs: 50 })
      const req = request('notify-lost', [{ name: 'in', digest: digest('n') }])
      let error: unknown
      try {
        await ledger.derive(req, async () => ({ result: 'computed' }))
      } catch (caught) {
        error = caught
      }
      console.log('R3', String(error), notified)
      expect(String(error)).toMatch(/NOTIFY/)
      expect(await store!.read(derivationKey(req))).toMatchObject({
        state: 'done',
        result: 'computed',
      })
      await ledger.close()
    })

    it('R7: a holder that heartbeats but never finishes blocks every waiter indefinitely', async () => {
      const [a, b] = await open(2, { leaseMs: 300, heartbeatMs: 100, pollMs: 20 })
      const req = request('hung', [{ name: 'in', digest: digest('hung input') }])
      const stop = new AbortController()
      // The transform makes no progress; only the caller's abort ends it.
      const holder = a!.ledger
        .derive(
          req,
          ({ signal }) =>
            new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            }),
          { signal: stop.signal },
        )
        .catch((error: unknown) => ({ aborted: String(error) }))
      await new Promise((resolve) => setTimeout(resolve, 100))
      let waiterRuns = 0
      const waiter = b!.ledger.derive(req, async () => {
        waiterRuns += 1
        return { result: 'waiter' }
      })
      // Ten leases pass; the waiter never takes over because the holder's timer keeps pulsing.
      const outcome = await Promise.race([
        waiter,
        new Promise((resolve) => setTimeout(() => resolve('still waiting'), 3_000)),
      ])
      console.log('R7', JSON.stringify(outcome), waiterRuns)
      expect(outcome).toBe('still waiting')
      expect(waiterRuns).toBe(0)
      stop.abort(new Error('test over'))
      await holder
      expect(await waiter).toMatchObject({ status: 'done', hit: false, result: 'waiter' })
    })

    it('S1: randomized contention keeps one published result per key', async () => {
      const ledgers = await open(6, { leaseMs: 300, heartbeatMs: 100, pollMs: 20 })
      const keys = Array.from({ length: 12 }, (_, i) =>
        request(`stress-${i}`, [{ name: 'in', digest: digest(`stress input ${i}`) }]),
      )
      const computed = new Map<string, number>()
      const calls: Array<Promise<{ key: string; outcome: DerivationOutcome; by: number }>> = []
      for (const [index, { ledger }] of ledgers.entries()) {
        for (const [k, req] of keys.entries()) {
          calls.push(
            (async () => {
              await new Promise((resolve) => setTimeout(resolve, (index * 7 + k * 3) % 25))
              const outcome = await ledger.derive(req, async ({ fence }) => {
                const key = derivationKey(req)
                computed.set(key, (computed.get(key) ?? 0) + 1)
                // Every third key stalls the whole process past its lease once, so holders and
                // waiters in this process race the takeover against the stale publish.
                if (k % 3 === 0 && fence === 1) {
                  const until = performance.now() + 650
                  while (performance.now() < until) {
                    /* busy: no timer runs */
                  }
                } else {
                  await new Promise((resolve) => setTimeout(resolve, 10 + ((index + k) % 5) * 15))
                }
                return { result: { by: index, fence } }
              })
              return { key: derivationKey(req), outcome, by: index }
            })(),
          )
        }
      }
      const settled = await Promise.all(calls)
      const byKey = new Map<string, Set<string>>()
      for (const { key, outcome } of settled) {
        expect(outcome.status).toBe('done')
        if (outcome.status !== 'done') continue
        const seen = byKey.get(key) ?? new Set()
        seen.add(outcome.resultDigest)
        byKey.set(key, seen)
      }
      const store = ledgers[0]!.store
      for (const req of keys) {
        const key = derivationKey(req)
        const row = await store.read(key)
        expect(row?.state).toBe('done')
        // Every caller of a key returned the one published result.
        expect([...(byKey.get(key) ?? [])]).toEqual([contentAddress(row?.result)])
        const outputs = await store.outputs(key)
        expect(outputs.map((o) => o.name)).toEqual(['result'])
      }
      console.log(
        'S1 computations per key',
        JSON.stringify([...computed.values()]),
        'superseded',
        settled.filter((s) => s.outcome.status === 'done' && s.outcome.fencedAttempts > 0).length,
      )
    })
  })
}

describe('derive review repro: store edges without a row (sqlite)', () => {
  it('R12: readersOf and inputsOf report a derivation that has no row', async () => {
    const root = await mkdtemp(join(tmpdir(), 'derive-orphan-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const prefix = 'orphan'
    let failRow = true
    const { database, adapter } = openSql(join(root, 'ledger.db'), (when, sql) => {
      if (when === 'before' && failRow && sql.includes(`INSERT INTO ${prefix}_derivations `))
        throw new Error('connection reset')
    })
    onTestFinished(() => database.close())
    const store = await createSqliteDerivationStore(adapter, { tablePrefix: prefix })
    const ledger = openDerivationLedger({ store, leaseMs: 15_000 })
    const input = digest('orphan input')
    const req: DerivationRequest = {
      transform: { id: 'orphan', codeDigest: CODE, kind: 'code' },
      inputs: [{ name: 'in', digest: input }],
    }
    await expect(ledger.derive(req, async () => ({ result: 1 }))).rejects.toThrow('connection reset')
    failRow = false
    const key = derivationKey(req)
    expect(await store.read(key)).toBeUndefined()
    const readers = await ledger.lineage.readersOf(input)
    const descendants = await ledger.lineage.descendantsOf(input)
    console.log('R12', JSON.stringify({ readers, descendants }))
    expect(readers.map((edge) => edge.key)).toEqual([key])
    expect(descendants).toEqual([])
    await ledger.close()
  })
})

/* ---------- graph derive: what the key does not cover ---------- */

const profile = {
  harness: 'cli-base',
  model: { provider: 'offline', default: 'offline/local-process' },
}
const directive = { surface: 'delegates/worker-brief', version: 1 }

function leaf(version: string, steps: string[]) {
  return (agentProfile: AgentProfile, _context?: WorkerSpawnContext) => {
    const name = agentProfile.name ?? 'unnamed'
    let artifact: ExecutorResult<unknown> | undefined
    const executorSpec: AgentSpec = {
      profile: agentProfile,
      harness: null,
      executor: {
        runtime: `scripted-${version}`,
        async execute(task) {
          steps.push(name)
          const out = { by: name, executor: version, saw: contentAddress(task) }
          artifact = {
            out,
            outRef: contentAddress(out),
            verdict: { valid: true, score: 1 },
            spent: { iterations: 1, tokens: { input: 3, output: 5 }, usd: 0, ms: 1 },
          }
          return artifact
        },
        async teardown() {
          return { destroyed: true }
        },
        resultArtifact() {
          if (!artifact) throw new Error(`${name} has not executed`)
          return artifact
        },
      },
    }
    return { name, act: async () => '', executorSpec }
  }
}

it('R5: a derive node replays a result computed by a different executor', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-derive-exec-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { database, adapter } = openSql(join(directory, 'ledger.db'))
  onTestFinished(() => database.close())
  const ledger = openDerivationLedger({ store: await createSqliteDerivationStore(adapter) })
  const loaded = await loadGraphFile('one.graph.json', {
    source: JSON.stringify({
      graph: 'derive-one',
      nodes: [{ id: 'answer', profile, derive: {} }],
      entry: [{ node: 'answer', task: '${trigger.q}' }],
      edges: [{ kind: 'routes', from: 'answer', to: { finish: 'done' }, directive }],
      budget: { maxIterations: 10 },
      check: { node: 'answer', pointer: '/by', exists: true },
    }),
  })
  const run = async (runId: string, version: string) => {
    const steps: string[] = []
    const result = await runGraph(graphFromStored(loaded.graph, { trigger: { q: 'same' } }), {
      runId,
      runDir: join(directory, runId),
      derivations: ledger,
      driverRetry: { enabled: false },
      makeLeafAgent: leaf(version, steps),
    })
    return { result, steps }
  }
  const first = await run('exec-v1', 'v1')
  const second = await run('exec-v2', 'v2')
  console.log('R5', JSON.stringify({ first: first.result.result, second: second.result.result }))
  expect(first.steps).toEqual(['answer'])
  // The v2 executor never ran: the node replayed the v1 executor's output.
  expect(second.steps).toEqual([])
  expect(JSON.stringify(second.result.result)).toContain('"executor":"v1"')
  await ledger.close()
})

it('R6: a check node recomputes when a trigger field it never reads changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-derive-trigger-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  const { database, adapter } = openSql(join(directory, 'ledger.db'))
  onTestFinished(() => database.close())
  const ledger = openDerivationLedger({ store: await createSqliteDerivationStore(adapter) })
  const loaded = await loadGraphFile('trigger.graph.json', {
    source: JSON.stringify({
      graph: 'derive-trigger',
      nodes: [
        { id: 'draft', profile, derive: {} },
        {
          id: 'lint',
          check: {
            command:
              'echo run >> lint.count; printf \'{"ok":true,"draft":%s}\\n\' "$(cat "$GRAPH_EVIDENCE/draft.json")"',
          },
          derive: {},
        },
        { id: 'summary', profile, derive: {} },
      ],
      entry: [{ node: 'draft', task: '${trigger.topic}' }],
      edges: [
        { kind: 'routes', from: 'draft', to: 'lint', evidence: ['draft'], directive },
        { kind: 'routes', from: 'lint', to: 'summary', evidence: ['lint'], directive },
      ],
      budget: { maxIterations: 20 },
      check: { node: 'summary', pointer: '/by', exists: true },
    }),
  })
  const run = async (runId: string, trigger: Record<string, string>) => {
    const steps: string[] = []
    const result = await runGraph(graphFromStored(loaded.graph, { trigger }), {
      runId,
      runDir: join(directory, runId),
      derivations: ledger,
      checkProcess: { cwd, run: runSettledCommand },
      driverRetry: { enabled: false },
      makeLeafAgent: leaf('v1', steps),
    })
    const lints = (await readFile(join(cwd, 'lint.count'), 'utf8')).trim().split('\n').length
    return { result, steps, lints }
  }
  const first = await run('trig-a', { topic: 'derive', requestedBy: 'alice' })
  const second = await run('trig-b', { topic: 'derive', requestedBy: 'bob' })
  console.log('R6', JSON.stringify({ first: first.lints, second: second.lints, steps: second.steps }))
  expect(first.steps).toEqual(['draft', 'summary'])
  expect(first.lints).toBe(1)
  // The agent entry replays; the check node, whose command reads only draft's evidence, reruns.
  expect(second.steps).not.toContain('draft')
  expect(second.lints).toBe(2)
  await ledger.close()
})
