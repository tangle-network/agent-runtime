/**
 * Review reproductions for the derive ledger at PR #3025 head 039e4d559. A case named FIXED asserts
 * the behavior the fix promises; a case named OPEN or NEW asserts the defect the reviewer claims,
 * so a green case confirms the claim and a red one refutes it. Scratch branch only; never merged.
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
  type PostgresListen,
} from '../../src/durable/derive-store'
import type { SqlAdapter } from '../../src/durable/sql-adapter'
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
const bytesDigest = (text: string) => digest(text)
const CODE = digest('review repro v2')

interface Raw {
  readonly adapter: SqlAdapter
  readonly listen?: PostgresListen
  close(): Promise<void>
}

const backends: Array<{
  name: 'sqlite' | 'postgres'
  skip: boolean
  raw(root: string): Promise<Raw>
  store(raw: Raw, prefix: string): Promise<DerivationStore>
}> = [
  {
    name: 'sqlite',
    skip: false,
    async raw(root) {
      const { database, adapter } = openSql(join(root, 'ledger.db'))
      return { adapter, close: async () => database.close() }
    },
    store: (raw, prefix) => createSqliteDerivationStore(raw.adapter, { tablePrefix: prefix }),
  },
  {
    name: 'postgres',
    skip: POSTGRES_URL === undefined,
    async raw() {
      const connection = await openPostgres(POSTGRES_URL as string)
      return { adapter: connection.adapter, listen: connection.listen, close: () => connection.close() }
    },
    store: (raw, prefix) =>
      createPostgresDerivationStore(raw.adapter, {
        tablePrefix: prefix,
        ...(raw.listen === undefined ? {} : { listen: raw.listen }),
      }),
  },
]

for (const backend of backends) {
  describe.skipIf(backend.skip)(`derive review repro v2 on ${backend.name}`, () => {
    let root: string
    const closers: Array<() => Promise<void>> = []
    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'derive-review-'))
    })
    afterAll(async () => {
      for (const close of closers.reverse()) await close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })
    const newPrefix = () => `r_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    async function open(
      count: number,
      options: Record<string, unknown> = {},
      prefix = newPrefix(),
      wrap: (adapter: SqlAdapter) => SqlAdapter = (adapter) => adapter,
    ) {
      const objects = createPrivateCasArtifactPort(join(root, 'cas'), 'derive')
      const out: Array<{ ledger: DerivationLedger; store: DerivationStore }> = []
      for (let i = 0; i < count; i += 1) {
        const raw = await backend.raw(root)
        const store = await backend.store({ ...raw, adapter: wrap(raw.adapter) }, prefix)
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
          await raw.close()
        })
        out.push({ ledger, store })
      }
      return out
    }
    const request = (id: string, inputs: DerivationRequest['inputs']): DerivationRequest => ({
      transform: { id, codeDigest: CODE, kind: 'code' },
      inputs,
    })
    const done = async (ledger: DerivationLedger, req: DerivationRequest, result: unknown) => {
      const out = await ledger.derive(req, async () => ({ result: result as never }))
      if (out.status !== 'done') throw new Error(`${req.transform.id} ${out.status}`)
      return out
    }

    it('H2 FIXED: a retry rewrites an object name and only the last attempt publishes objects', async () => {
      const [{ ledger }] = await open(1)
      const req = request('transcribe', [{ name: 'audio', digest: digest('audio') }])
      let tries = 0
      const outcome = await ledger!.derive(req, async ({ putObject }) => {
        tries += 1
        await putObject('raw.json', new TextEncoder().encode(`raw ${tries}`))
        if (tries === 1) {
          await putObject('partial.json', new TextEncoder().encode('half of attempt 1'))
          throw new Error('provider 503 after the raw response was stored')
        }
        return { result: { tries } }
      })
      console.log('H2', JSON.stringify(outcome))
      if (outcome.status !== 'done') throw new Error(`expected done, got ${outcome.status}`)
      expect(tries).toBe(2)
      expect(outcome.outputs.map((o) => o.name).sort()).toEqual(['raw.json', 'result'])
      const raw = outcome.outputs.find((o) => o.name === 'raw.json')!
      expect(raw.digest).toBe(bytesDigest('raw 2'))
      expect(new TextDecoder().decode(await ledger!.readObject(raw))).toBe('raw 2')
      expect(await ledger!.lineage.producersOf(bytesDigest('half of attempt 1'))).toEqual([])
    })

    it('M2 FIXED: with from, equal small results join no unrelated chain', async () => {
      const [{ ledger }] = await open(1)
      const sourceA = digest('principal A transcript')
      const sourceB = digest('principal B transcript')
      const validA = await done(ledger!, request('validate-a', [{ name: 'in', digest: sourceA }]), {
        ok: true,
      })
      const validB = await done(ledger!, request('validate-b', [{ name: 'in', digest: sourceB }]), {
        ok: true,
      })
      expect(validA.resultDigest).toBe(validB.resultDigest)
      const indexB = await done(
        ledger!,
        request('index-b', [{ name: 'verdict', digest: validB.resultDigest, from: validB.key }]),
        { indexed: 'b' },
      )
      const descendantsOfA = await ledger!.lineage.descendantsOf(sourceA)
      const ancestorsOfIndexB = await ledger!.lineage.ancestorsOf(indexB.key)
      console.log('M2', JSON.stringify({ descendantsOfA, ancestorsOfIndexB }))
      expect(descendantsOfA).toEqual([validA.key])
      expect(ancestorsOfIndexB).toEqual([validB.key])
    })

    it('N2 DOCUMENTED: a shared derivation is in the closure of whichever chain claimed it first', async () => {
      const sourceA = digest('principal A transcript (order)')
      const sourceB = digest('principal B transcript (order)')
      // The same two chains in two fresh ledgers, A first in one and B first in the other.
      const chains = async (first: 'a' | 'b') => {
        const [{ ledger }] = await open(1)
        const valid = {
          a: await done(ledger!, request('validate-a', [{ name: 'in', digest: sourceA }]), { ok: true }),
          b: await done(ledger!, request('validate-b', [{ name: 'in', digest: sourceB }]), { ok: true }),
        }
        // A step that reads only the gate result: one key for both chains.
        const gate = (from: string) =>
          request('publish-gate', [{ name: 'gate', digest: valid.a.resultDigest, from }])
        const order = first === 'a' ? (['a', 'b'] as const) : (['b', 'a'] as const)
        const shared = []
        for (const who of order) shared.push(await done(ledger!, gate(valid[who].key), { open: true }))
        expect(shared[0]!.key).toBe(shared[1]!.key)
        expect(shared.map((s) => s.hit)).toEqual([false, true])
        return {
          key: shared[0]!.key,
          a: await ledger!.lineage.descendantsOf(sourceA),
          b: await ledger!.lineage.descendantsOf(sourceB),
        }
      }
      const aFirst = await chains('a')
      const bFirst = await chains('b')
      console.log('N2', JSON.stringify({ aFirst, bFirst }))
      // Both chains used the shared step in both ledgers, yet only the first claimant's closure
      // has it: the answer depends on which chain arrived first.
      expect(aFirst.a).toContain(aFirst.key)
      expect(aFirst.b).not.toContain(aFirst.key)
      expect(bFirst.b).toContain(bFirst.key)
      expect(bFirst.a).not.toContain(bFirst.key)
    })

    it('N1 FIXED: opening a store adds the producer column to a table set created by #3018', async () => {
      const prefix = newPrefix()
      const raw = await backend.raw(root)
      closers.push(() => raw.close())
      // #3018's DDL for the input edges, as main created it before this PR.
      await raw.adapter.exec(`CREATE TABLE IF NOT EXISTS ${prefix}_derivation_inputs (
        key TEXT NOT NULL,
        name TEXT NOT NULL,
        digest TEXT NOT NULL,
        role TEXT NOT NULL,
        PRIMARY KEY (key, name)
      )`)
      // Three openers at once race the ALTER.
      const opened = await Promise.all([open(1, {}, prefix), open(1, {}, prefix), open(1, {}, prefix)])
      const ledger = opened[0]![0]!.ledger
      const source = digest('upgraded input')
      const first = await done(ledger, request('upgraded', [{ name: 'in', digest: source }]), 1)
      const second = await done(
        opened[2]![0]!.ledger,
        request('upgraded-next', [{ name: 'in', digest: first.resultDigest, from: first.key }]),
        2,
      )
      expect(await ledger.lineage.inputsOf(second.key)).toEqual([
        expect.objectContaining({ name: 'in', producer: first.key }),
      ])
      expect((await ledger.lineage.descendantsOf(source)).sort()).toEqual([first.key, second.key].sort())
    })

    it.skipIf(backend.name !== 'postgres')(
      'L1 FIXED: a failed pg_notify after a committed publish or release reports the write',
      async () => {
        let notifies = 0
        const deaf = (adapter: SqlAdapter): SqlAdapter => ({
          exec: (sql, params) => adapter.exec(sql, params),
          async query(sql, params) {
            if (sql.includes('pg_notify')) {
              notifies += 1
              throw new Error('Connection terminated unexpectedly')
            }
            return adapter.query(sql, params)
          },
        })
        const [{ ledger, store }] = await open(1, { retry: { attempts: 1 } }, newPrefix(), deaf)
        const req = request('notify-lost', [{ name: 'in', digest: digest('n') }])
        expect(await ledger!.derive(req, async () => ({ result: 'computed' }))).toMatchObject({
          status: 'done',
          hit: false,
          result: 'computed',
        })
        const released = request('notify-lost-release', [{ name: 'in', digest: digest('n2') }])
        expect(
          await ledger!.derive(released, async () => {
            throw new Error('provider 503')
          }),
        ).toMatchObject({ status: 'failed', sticky: false })
        expect(await store!.read(derivationKey(released))).toMatchObject({ state: 'open' })
        console.log('L1 notifies', notifies)
        expect(notifies).toBeGreaterThanOrEqual(2)
      },
    )

    it('M3 BY DESIGN: a hung holder still blocks waiters; AbortSignal.timeout releases its key', async () => {
      const [a, b] = await open(2, { leaseMs: 300, heartbeatMs: 100, pollMs: 20 })
      const hang = ({ signal }: { signal: AbortSignal }) =>
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      const waitFor = async (req: DerivationRequest) => {
        let runs = 0
        const waiter = b!.ledger.derive(req, async () => {
          runs += 1
          return { result: 'waiter' }
        })
        const outcome = await Promise.race([
          waiter,
          new Promise((resolve) => setTimeout(() => resolve('still waiting'), 3_000)),
        ])
        return { waiter, outcome, runs: () => runs }
      }
      // Without a bound the waiter waits on a holder that heartbeats and never finishes.
      const stop = new AbortController()
      const hung = request('hung', [{ name: 'in', digest: digest('hung input') }])
      const holder = a!.ledger.derive(hung, hang, { signal: stop.signal }).catch(String)
      await new Promise((resolve) => setTimeout(resolve, 100))
      const unbounded = await waitFor(hung)
      expect(unbounded.outcome).toBe('still waiting')
      stop.abort(new Error('test over'))
      await holder
      expect(await unbounded.waiter).toMatchObject({ status: 'done', result: 'waiter' })
      // The documented remedy: the holder bounds its transform with AbortSignal.timeout.
      const bounded = request('bounded', [{ name: 'in', digest: digest('bounded input') }])
      const timed = a!.ledger.derive(bounded, hang, { signal: AbortSignal.timeout(500) }).catch(String)
      await new Promise((resolve) => setTimeout(resolve, 100))
      const remedied = await waitFor(bounded)
      console.log('M3', JSON.stringify({ remedied: remedied.outcome, holder: await timed }))
      expect(remedied.outcome).toMatchObject({ status: 'done', hit: false, result: 'waiter' })
      expect(remedied.runs()).toBe(1)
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
        expect([...(byKey.get(key) ?? [])]).toEqual([contentAddress(row?.result)])
        expect((await store.outputs(key)).map((o) => o.name)).toEqual(['result'])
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

/* ---------- graph derive ---------- */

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

it('L2 OPEN: a check node recomputes when a trigger field it never reads changes', async () => {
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
      // The check command reads the trigger from GRAPH_INPUT only when the run is given it.
      trigger,
      checkProcess: { cwd, run: runSettledCommand },
      driverRetry: { enabled: false },
      makeLeafAgent: leaf('v1', steps),
    })
    expect(result.result.kind, JSON.stringify(result.stopped)).toBe('winner')
    const lints = (await readFile(join(cwd, 'lint.count'), 'utf8')).trim().split('\n').length
    return { steps, lints }
  }
  const first = await run('trig-a', { topic: 'derive', requestedBy: 'alice' })
  const second = await run('trig-b', { topic: 'derive', requestedBy: 'bob' })
  console.log('L2', JSON.stringify({ first, second }))
  expect(first.steps.sort()).toEqual(['draft', 'summary'])
  expect(first.lints).toBe(1)
  // The agent entry replays; the check node, whose command reads only draft's evidence, reruns.
  expect(second.steps).not.toContain('draft')
  expect(second.lints).toBe(2)
  await ledger.close()
})
