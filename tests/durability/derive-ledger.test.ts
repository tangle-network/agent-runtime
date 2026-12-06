import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { contentAddress } from '../../src/durable/content-address'
import {
  DerivationFailure,
  type DerivationLedger,
  type DerivationLedgerOptions,
  type DerivationRequest,
  derivationKey,
  openDerivationLedger,
} from '../../src/durable/derive'
import {
  createPostgresDerivationStore,
  createSqliteDerivationStore,
  type DerivationStore,
} from '../../src/durable/derive-store'
import { createPrivateCasArtifactPort } from '../../src/runtime/private-cas'
import { openPostgres, POSTGRES_URL } from '../helpers/durability/postgres-adapter'
import { openSql } from '../helpers/durability/sql-adapter'

vi.setConfig({ testTimeout: 60_000 })

const digest = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`
const CODE = digest('transform code v1')

/** One connection to the backend under test: the ledgers of different processes each hold one. */
interface Backend {
  readonly name: string
  connect(prefix: string): Promise<{ store: DerivationStore; close(): Promise<void> }>
  dispose(): Promise<void>
}

async function sqliteBackend(): Promise<Backend> {
  const root = await mkdtemp(join(tmpdir(), 'derive-ledger-'))
  const path = join(root, 'ledger.db')
  return {
    name: 'sqlite',
    async connect(prefix) {
      const { database, adapter } = openSql(path)
      const store = await createSqliteDerivationStore(adapter, { tablePrefix: prefix })
      return { store, close: async () => database.close() }
    },
    dispose: () => rm(root, { recursive: true, force: true }),
  }
}

function postgresBackend(url: string): Backend {
  return {
    name: 'postgres',
    async connect(prefix) {
      const connection = openPostgres(url)
      const store = await createPostgresDerivationStore(connection.adapter, {
        tablePrefix: prefix,
        listen: connection.listen,
      })
      return { store, close: () => connection.close() }
    },
    dispose: async () => {},
  }
}

const backends: Array<{ name: string; make: () => Promise<Backend>; skip: boolean }> = [
  { name: 'sqlite', make: sqliteBackend, skip: false },
  {
    name: 'postgres',
    make: async () => postgresBackend(POSTGRES_URL as string),
    skip: POSTGRES_URL === undefined,
  },
]

for (const { name, make, skip } of backends) {
  describe.skipIf(skip)(`derivation ledger on ${name}`, () => {
    let backend: Backend
    let casRoot: string
    const opened: Array<{ ledger: DerivationLedger; close(): Promise<void> }> = []
    beforeAll(async () => {
      backend = await make()
      casRoot = await mkdtemp(join(tmpdir(), 'derive-cas-'))
    })
    afterAll(async () => {
      for (const { ledger, close } of opened) {
        await ledger.close()
        await close()
      }
      await backend?.dispose()
      await rm(casRoot, { recursive: true, force: true })
    })

    /** A fresh table set per case, and one ledger per simulated process on it. No case here
     *  waits out a lease, so the lease is long enough that a loaded host never expires a live one;
     *  derive-contention.test.ts proves takeover across real processes. */
    async function ledgers(count: number, options: Partial<DerivationLedgerOptions> = {}) {
      const prefix = `d_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const objects = createPrivateCasArtifactPort(casRoot, 'derive')
      const out: Array<{ ledger: DerivationLedger; store: DerivationStore }> = []
      for (let i = 0; i < count; i += 1) {
        const { store, close } = await backend.connect(prefix)
        const ledger = openDerivationLedger({
          store,
          objects,
          leaseMs: 15_000,
          heartbeatMs: 250,
          pollMs: 50,
          retry: { attempts: 3, baseMs: 10, maxMs: 40 },
          ...options,
        })
        opened.push({ ledger, close })
        out.push({ ledger, store })
      }
      return out
    }

    const request = (overrides: Partial<DerivationRequest> = {}): DerivationRequest => ({
      transform: { id: 'transcribe', codeDigest: CODE, kind: 'model', model: { id: 'whisper-1' } },
      inputs: [{ name: 'audio', digest: digest('episode 1 audio') }],
      params: { language: 'en' },
      ...overrides,
    })

    it('keys by transform, model salt, sorted inputs with roles and params', () => {
      const base = request()
      const key = derivationKey(base)
      expect(key).toMatch(/^sha256:[0-9a-f]{64}$/)
      const two = [
        { name: 'audio', digest: digest('a') },
        { name: 'notes', digest: digest('b'), role: 'excludes' as const },
      ]
      expect(derivationKey(request({ inputs: two }))).toBe(
        derivationKey(request({ inputs: [...two].reverse() })),
      )
      expect(derivationKey(request({ inputs: [two[0]!, { ...two[1]!, role: 'uses' }] }))).not.toBe(
        derivationKey(request({ inputs: two })),
      )
      expect(derivationKey(request({ params: { language: 'fr' } }))).not.toBe(key)
      expect(
        derivationKey(
          request({ transform: { ...base.transform, model: { id: 'whisper-1', salt: 'r2' } } }),
        ),
      ).not.toBe(key)
      expect(
        derivationKey(request({ transform: { ...base.transform, codeDigest: digest('v2') } })),
      ).not.toBe(key)
      expect(() =>
        derivationKey(
          request({ transform: { id: 'fetch', codeDigest: CODE, kind: 'observation' } }),
        ),
      ).toThrow(/freshness/)
      const observe = (freshness: string) =>
        derivationKey({
          transform: { id: 'fetch', codeDigest: CODE, kind: 'observation' },
          inputs: [{ name: 'url', digest: digest('https://example.test/feed'), role: 'observes' }],
          params: { freshness },
        })
      expect(observe('2026-12-05')).toBe(observe('2026-12-05'))
      expect(observe('2026-12-06')).not.toBe(observe('2026-12-05'))
    })

    it('computes a key once, replays it as a hit and records how it was computed', async () => {
      const [{ ledger }] = await ledgers(1)
      let runs = 0
      const first = await ledger.derive(
        request(),
        async () => {
          runs += 1
          return { result: { text: 'hello' }, servedModel: 'whisper-1-2026', cost: 0.25 }
        },
        { runRef: 'run-a/transcribe' },
      )
      expect(first).toMatchObject({ status: 'done', hit: false, result: { text: 'hello' } })
      const second = await ledger!.derive(request(), async () => {
        runs += 1
        return { result: { text: 'other' } }
      })
      expect(runs).toBe(1)
      expect(second).toMatchObject({
        status: 'done',
        hit: true,
        result: { text: 'hello' },
        resultDigest: contentAddress({ text: 'hello' }),
        record: {
          servedModel: 'whisper-1-2026',
          cost: 0.25,
          attempts: 1,
          fence: 1,
          runRef: 'run-a/transcribe',
          transform: { id: 'transcribe', kind: 'model', model: { id: 'whisper-1' } },
        },
      })
      if (second.status !== 'done') throw new Error('unreachable')
      expect(Date.parse(second.record.finishedAt)).toBeGreaterThanOrEqual(
        Date.parse(second.record.startedAt),
      )
    })

    it('computes a key once when two processes derive it at the same time', async () => {
      const [a, b] = await ledgers(2)
      let runs = 0
      const run = async () => {
        runs += 1
        await new Promise((resolve) => setTimeout(resolve, 400))
        return { result: { runs } }
      }
      const outcomes = await Promise.all([
        a!.ledger.derive(request(), run),
        b!.ledger.derive(request(), run),
      ])
      expect(runs).toBe(1)
      expect(outcomes.map((outcome) => outcome.status)).toEqual(['done', 'done'])
      expect(outcomes.filter((outcome) => outcome.status === 'done' && outcome.hit)).toHaveLength(1)
      expect(new Set(outcomes.map((o) => (o.status === 'done' ? o.resultDigest : '')))).toEqual(
        new Set([contentAddress({ runs: 1 })]),
      )
    })

    it('retries transient failures under one claim and succeeds', async () => {
      const [{ ledger, store }] = await ledgers(1)
      let tries = 0
      const outcome = await ledger!.derive(request(), async ({ attempt }) => {
        tries += 1
        expect(attempt).toBe(tries)
        if (tries < 3) throw new Error('provider 503')
        return { result: 'ok' }
      })
      expect(outcome).toMatchObject({ status: 'done', hit: false, record: { attempts: 3 } })
      expect(await store!.read(ledger!.key(request()))).toMatchObject({
        state: 'done',
        attempts: 3,
        fence: 1,
      })
    })

    it('never makes a transient failure sticky', async () => {
      const [{ ledger, store }] = await ledgers(1)
      const exhausted = await ledger!.derive(request(), async () => {
        throw new Error('provider 503')
      })
      expect(exhausted).toMatchObject({
        status: 'failed',
        sticky: false,
        failure: { kind: 'transient', errorClass: 'Error', attempts: 3 },
      })
      expect(await store!.read(ledger!.key(request()))).toMatchObject({ state: 'open' })
      const retried = await ledger!.derive(request(), async () => ({ result: 'recovered' }))
      expect(retried).toMatchObject({ status: 'done', hit: false, result: 'recovered' })
      expect(await store!.read(ledger!.key(request()))).toMatchObject({ state: 'done', fence: 2 })
    })

    it('keeps an input failure sticky with its error class', async () => {
      const [a, b] = await ledgers(2)
      let runs = 0
      const failed = await a!.ledger.derive(request(), async () => {
        runs += 1
        throw new DerivationFailure('input', 'unsupported-codec', 'audio codec is not decodable')
      })
      expect(failed).toMatchObject({
        status: 'failed',
        hit: false,
        sticky: true,
        failure: { kind: 'input', errorClass: 'unsupported-codec', attempts: 1 },
      })
      const replay = await b!.ledger.derive(request(), async () => {
        runs += 1
        return { result: 'should not run' }
      })
      expect(runs).toBe(1)
      expect(replay).toMatchObject({
        status: 'failed',
        hit: true,
        sticky: true,
        failure: { errorClass: 'unsupported-codec' },
      })
      const oversized = await a!.ledger.derive(
        request({ params: { language: 'de' } }),
        async () => ({ result: 'x'.repeat(300_000) }),
      )
      expect(oversized).toMatchObject({
        status: 'failed',
        sticky: true,
        failure: { kind: 'input', errorClass: 'inline-result-too-large' },
      })
    })

    it('releases a budget-refused key unsticky', async () => {
      const [{ ledger, store }] = await ledgers(1)
      const refused = await ledger!.derive(request(), async () => {
        throw new DerivationFailure('budget-refused', 'run-budget', 'run budget exhausted')
      })
      expect(refused).toMatchObject({ status: 'budget-refused', failure: { attempts: 1 } })
      expect(await store!.read(ledger!.key(request()))).toMatchObject({ state: 'open' })
      expect(await ledger!.derive(request(), async () => ({ result: 1 }))).toMatchObject({
        status: 'done',
        hit: false,
      })
    })

    it('keeps outputs invisible until the fenced publish', async () => {
      const [{ ledger }] = await ledgers(1)
      const bytes = new TextEncoder().encode('segment bytes')
      const objectDigest = digest('segment bytes')
      const key = ledger!.key(request())
      const outcome = await ledger!.derive(request(), async ({ putObject }) => {
        const object = await putObject('segments.json', bytes)
        expect(object.digest).toBe(objectDigest)
        expect(await ledger!.lineage.outputsOf(key)).toEqual([])
        expect(await ledger!.lineage.producersOf(objectDigest)).toEqual([])
        expect(await ledger!.read(key)).toMatchObject({ state: 'running' })
        return { result: { segments: 1 } }
      })
      if (outcome.status !== 'done') throw new Error(`expected done, got ${outcome.status}`)
      expect(outcome.outputs.map((output) => output.name).sort()).toEqual([
        'result',
        'segments.json',
      ])
      expect(await ledger!.lineage.producersOf(objectDigest)).toEqual([key])
      const object = outcome.outputs.find((output) => output.name === 'segments.json')!
      expect(new TextDecoder().decode(await ledger!.readObject(object))).toBe('segment bytes')
    })

    it('refuses a stale holder: a takeover fences its publish and hides its staged outputs', async () => {
      const [{ store }] = await ledgers(1)
      const key = derivationKey(request())
      const row = {
        key,
        transformId: 'transcribe',
        transformKind: 'model',
        codeDigest: CODE,
        modelId: 'whisper-1',
        leaseMs: 1_000,
        at: new Date().toISOString(),
        inputs: [{ name: 'audio', digest: digest('episode 1 audio'), role: 'uses' as const }],
      }
      expect(await store!.claim({ ...row, owner: 'a' })).toEqual({ claimed: true, fence: 1 })
      const contender = await store!.claim({ ...row, owner: 'b' })
      if (contender.claimed) throw new Error('second claim must observe the first')
      const observed = contender.current
      expect(
        await store!.takeover({
          key,
          owner: 'b',
          state: 'running',
          fence: observed.fence,
          pulse: observed.pulse,
          leaseMs: 1_000,
          at: new Date().toISOString(),
        }),
      ).toBe(2)
      // A takeover that observed a stale pulse loses the race.
      expect(
        await store!.takeover({
          key,
          owner: 'c',
          state: 'running',
          fence: observed.fence,
          pulse: observed.pulse,
          leaseMs: 1_000,
          at: new Date().toISOString(),
        }),
      ).toBeUndefined()
      const at = new Date().toISOString()
      expect(await store!.heartbeat({ key, fence: 1, owner: 'a', at })).toBe(false)
      await store!.stageOutputs(key, 1, [{ name: 'result', digest: digest('stale') }])
      expect(
        await store!.publish({
          key,
          fence: 1,
          owner: 'a',
          at,
          result: 'stale',
          resultDigest: digest('stale'),
          record: {},
        }),
      ).toBe(false)
      expect(await store!.settle({ key, fence: 1, owner: 'a', at, state: 'failed' })).toBe(false)
      await store!.stageOutputs(key, 2, [{ name: 'result', digest: digest('fresh') }])
      expect(await store!.outputs(key)).toEqual([])
      expect(
        await store!.publish({
          key,
          fence: 2,
          owner: 'b',
          at,
          result: 'fresh',
          resultDigest: digest('fresh'),
          record: {},
        }),
      ).toBe(true)
      expect(await store!.outputs(key)).toEqual([{ key, name: 'result', digest: digest('fresh') }])
      expect(await store!.producers(digest('stale'))).toEqual([])
      expect(await store!.read(key)).toMatchObject({ state: 'done', fence: 2, owner: 'b' })
    })

    it('yields a pending handle instead of holding a waiter', async () => {
      const [a, b] = await ledgers(2)
      const held = await a!.ledger.claim(request())
      if (held.status !== 'claimed') throw new Error(`expected a claim, got ${held.status}`)
      let runs = 0
      const waiting = await b!.ledger.derive(
        request(),
        async () => {
          runs += 1
          return { result: 'b' }
        },
        { wait: 'yield' },
      )
      if (waiting.status !== 'pending') throw new Error(`expected pending, got ${waiting.status}`)
      const ready = waiting.ready()
      await held.run(async () => ({ result: 'a' }))
      await ready
      const resumed = await waiting.resume()
      expect(runs).toBe(0)
      expect(resumed).toMatchObject({ status: 'done', hit: true, result: 'a' })
    })

    it.skipIf(name !== 'postgres')(
      'wakes a waiter in another process by notification',
      async () => {
        const [a, b] = await ledgers(2, { pollMs: 600_000 })
        const held = await a!.ledger.claim(request())
        if (held.status !== 'claimed') throw new Error(`expected a claim, got ${held.status}`)
        const waiting = b!.ledger.derive(request(), async () => ({ result: 'b' }))
        await new Promise((resolve) => setTimeout(resolve, 300))
        const started = performance.now()
        await held.run(async () => ({ result: 'a' }))
        expect(await waiting).toMatchObject({ status: 'done', hit: true, result: 'a' })
        expect(performance.now() - started).toBeLessThan(5_000)
      },
    )

    it('opens one table set from several connections at once', async () => {
      const prefix = `d_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const connections = await Promise.all(
        Array.from({ length: 6 }, () => backend.connect(prefix)),
      )
      const each = connections.map(({ store, close }) => {
        const ledger = openDerivationLedger({ store })
        opened.push({ ledger, close })
        return ledger
      })
      const ledger = each[0]!
      expect(await ledger.derive(request(), async () => ({ result: 'one' }))).toMatchObject({
        status: 'done',
        hit: false,
      })
      for (const { store } of connections)
        expect(await store.read(ledger.key(request()))).toMatchObject({ state: 'done' })
    })

    it('wakes a waiter whose read was in flight when the key published', async () => {
      const prefix = `d_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const { store, close } = await backend.connect(prefix)
      let reads = 0
      let stalled: () => void = () => undefined
      const stall = new Promise<void>((resolve) => {
        stalled = resolve
      })
      let release: () => void = () => undefined
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      // The waiter's second read returns the row as it stood before the publish, after the
      // publish has landed: exactly when a notification arrives during a read.
      const slow: DerivationStore = {
        ...store,
        async read(key) {
          const row = await store.read(key)
          reads += 1
          if (reads === 2) {
            stalled()
            await released
          }
          return row
        },
      }
      // No heartbeat and no poll falls inside the case: only the publish's wakeup can end it.
      const ledger = openDerivationLedger({
        store: slow,
        leaseMs: 60_000,
        heartbeatMs: 20_000,
        pollMs: 600_000,
      })
      opened.push({ ledger, close })
      const held = await ledger.claim(request())
      if (held.status !== 'claimed') throw new Error(`expected a claim, got ${held.status}`)
      reads = 0
      let runs = 0
      const waiting = ledger.derive(request(), async () => {
        runs += 1
        return { result: 'waiter' }
      })
      await stall
      expect(await held.run(async () => ({ result: 'holder' }))).toMatchObject({ status: 'done' })
      release()
      const outcome = await Promise.race([
        waiting,
        new Promise((resolve) => setTimeout(() => resolve('still waiting'), 5_000)),
      ])
      expect(outcome).toMatchObject({ status: 'done', hit: true, result: 'holder' })
      expect(runs).toBe(0)
    })

    it('answers lineage both ways and closes over exactly the reachable derivations', async () => {
      const [{ ledger }] = await ledgers(1)
      const raw = digest('raw transcript')
      const heldOut = digest('held-out episodes')
      const other = digest('unrelated source')
      const step = (id: string, inputs: DerivationRequest['inputs']) =>
        ledger!.derive({ transform: { id, codeDigest: CODE, kind: 'code' }, inputs }, async () => ({
          result: { id },
        }))
      const clean = await step('clean', [{ name: 'raw', digest: raw }])
      if (clean.status !== 'done') throw new Error('clean failed')
      const chunk = await step('chunk', [{ name: 'clean', digest: clean.resultDigest }])
      if (chunk.status !== 'done') throw new Error('chunk failed')
      const split = await step('split', [
        { name: 'chunks', digest: chunk.resultDigest },
        { name: 'held-out', digest: heldOut, role: 'excludes' },
      ])
      const unrelated = await step('unrelated', [{ name: 'source', digest: other }])
      if (split.status !== 'done' || unrelated.status !== 'done') throw new Error('step failed')
      const sorted = (keys: string[]) => [...keys].sort()

      expect(sorted(await ledger!.lineage.descendantsOf(raw))).toEqual(
        sorted([clean.key, chunk.key, split.key]),
      )
      expect(sorted(await ledger!.lineage.descendantsOf(clean.resultDigest))).toEqual(
        sorted([chunk.key, split.key]),
      )
      expect(await ledger!.lineage.descendantsOf(heldOut)).toEqual([split.key])
      expect(await ledger!.lineage.descendantsOf(heldOut, { roles: ['uses'] })).toEqual([])
      expect(sorted(await ledger!.lineage.ancestorsOf(split.key))).toEqual(
        sorted([clean.key, chunk.key]),
      )
      expect(await ledger!.lineage.ancestorsOf(clean.key)).toEqual([])
      expect(await ledger!.lineage.readersOf(heldOut)).toEqual([
        { key: split.key, name: 'held-out', digest: heldOut, role: 'excludes' },
      ])
      expect(await ledger!.lineage.readersOf(heldOut, { roles: ['uses'] })).toEqual([])
      expect(await ledger!.lineage.producersOf(chunk.resultDigest)).toEqual([chunk.key])
      expect(await ledger!.lineage.inputsOf(chunk.key)).toEqual([
        { key: chunk.key, name: 'clean', digest: clean.resultDigest, role: 'uses' },
      ])
    })
  })
}
