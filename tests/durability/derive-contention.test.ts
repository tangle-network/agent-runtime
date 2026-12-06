import { type ChildProcess, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createPostgresDerivationStore,
  createSqliteDerivationStore,
  type DerivationStore,
} from '../../src/durable/derive-store'
import { compileFixture } from '../helpers/compile-fixture'
import { openPostgres, POSTGRES_URL } from '../helpers/durability/postgres-adapter'
import { openSql } from '../helpers/durability/sql-adapter'

// Each case waits out one 2 s lease at most; the bound only stops a hung child.
vi.setConfig({ testTimeout: 120_000 })

const digest = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`

let fixture: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  fixture = await compileFixture('tests/helpers/durability/derive-child.ts')
})
afterAll(async () => {
  await fixture?.dispose()
})

type ChildMessage =
  | { type: 'running'; label: string; fence: number }
  | {
      type: 'outcome'
      label: string
      outcome: {
        status: string
        hit?: boolean
        result?: { by: string; fence: number }
        fencedAttempts?: number
        outputs?: Array<{ name: string; digest: string }>
      }
    }

interface Child {
  readonly process: ChildProcess
  next(type: ChildMessage['type']): Promise<ChildMessage>
  readonly seen: ChildMessage[]
}

const backends = [
  { name: 'sqlite', skip: false },
  { name: 'postgres', skip: POSTGRES_URL === undefined },
] as const

for (const { name, skip } of backends) {
  describe.skipIf(skip)(`derive contention across processes on ${name}`, () => {
    const children = new Set<ChildProcess>()
    const roots: string[] = []
    const closers: Array<() => Promise<void>> = []
    afterAll(async () => {
      for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
      for (const close of closers) await close()
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    /** A fresh shared directory and table set; the parent creates the tables before any child. */
    async function setup() {
      const shared = await mkdtemp(join(tmpdir(), 'derive-contention-'))
      roots.push(shared)
      const prefix = `c_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const location = name === 'postgres' ? (POSTGRES_URL as string) : join(shared, 'ledger.db')
      let store: DerivationStore
      if (name === 'postgres') {
        const connection = await openPostgres(location)
        closers.push(() => connection.close())
        store = await createPostgresDerivationStore(connection.adapter, { tablePrefix: prefix })
      } else {
        const { database, adapter } = openSql(location)
        closers.push(async () => database.close())
        store = await createSqliteDerivationStore(adapter, { tablePrefix: prefix })
      }
      const start = (label: string): Child => {
        const child = spawn(
          process.execPath,
          [fixture.path, name, location, prefix, shared, label],
          {
            stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
          },
        )
        children.add(child)
        const seen: ChildMessage[] = []
        const waiting = new Map<string, (message: ChildMessage) => void>()
        child.on('message', (message: ChildMessage) => {
          seen.push(message)
          waiting.get(message.type)?.(message)
        })
        return {
          process: child,
          seen,
          next: (type) =>
            new Promise((resolve, reject) => {
              const found = seen.find((message) => message.type === type)
              if (found) return resolve(found)
              waiting.set(type, resolve)
              child.once('exit', (code, signal) =>
                reject(new Error(`${label} exited ${code ?? signal} before ${type}`)),
              )
            }),
        }
      }
      const computations = () =>
        readFileSync(join(shared, 'computations.log'), 'utf8').trim().split('\n')
      return { store, start, computations }
    }

    it('computes a key once when two processes derive it together', async () => {
      const { store, start, computations } = await setup()
      const a = start('A')
      const b = start('B')
      const first = (await Promise.race([a.next('running'), b.next('running')])) as Extract<
        ChildMessage,
        { type: 'running' }
      >
      const [holder, waiter] = first.label === 'A' ? [a, b] : [b, a]
      // The waiter stays parked while the holder heartbeats through more than one lease.
      await new Promise((resolve) => setTimeout(resolve, 3_000))
      expect(waiter.seen.filter((message) => message.type === 'running')).toEqual([])
      holder.process.send('finish')
      const outcomes = (await Promise.all([
        holder.next('outcome'),
        waiter.next('outcome'),
      ])) as Array<Extract<ChildMessage, { type: 'outcome' }>>
      expect(computations()).toEqual([`${first.label} 1`])
      expect(outcomes.map((message) => message.outcome)).toEqual([
        expect.objectContaining({ status: 'done', hit: false, fencedAttempts: 0 }),
        expect.objectContaining({ status: 'done', hit: true, fencedAttempts: 0 }),
      ])
      for (const message of outcomes)
        expect(message.outcome.result).toEqual({ by: first.label, fence: 1 })
      const [key] = await store.producers(digest(`computed by ${first.label}`))
      expect(await store.read(key!)).toMatchObject({ state: 'done', fence: 1, attempts: 1 })
    })

    it('takes over a holder paused past its lease and refuses its stale publish', async () => {
      const { store, start, computations } = await setup()
      const a = start('A')
      expect(await a.next('running')).toMatchObject({ label: 'A', fence: 1 })
      const b = start('B')
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(b.seen).toEqual([])
      a.process.kill('SIGSTOP')
      // B observes A's progress counter frozen for one lease and takes the key over at fence 2.
      expect(await b.next('running')).toMatchObject({ label: 'B', fence: 2 })
      b.process.send('finish')
      const bOutcome = (await b.next('outcome')) as Extract<ChildMessage, { type: 'outcome' }>
      expect(bOutcome.outcome).toMatchObject({
        status: 'done',
        hit: false,
        fencedAttempts: 0,
        result: { by: 'B', fence: 2 },
      })
      a.process.kill('SIGCONT')
      a.process.send('finish')
      const aOutcome = (await a.next('outcome')) as Extract<ChildMessage, { type: 'outcome' }>
      // A computed, staged its outputs under fence 1 and was refused; it replays B's publication.
      expect(aOutcome.outcome).toMatchObject({
        status: 'done',
        hit: true,
        fencedAttempts: 1,
        result: { by: 'B', fence: 2 },
      })
      expect(computations()).toEqual(['A 1', 'B 2'])
      const blob = (by: string) => digest(`computed by ${by}`)
      const rows = await store.producers(blob('B'))
      expect(rows).toHaveLength(1)
      expect(await store.producers(blob('A'))).toEqual([])
      const row = await store.read(rows[0]!)
      expect(row).toMatchObject({ state: 'done', fence: 2, result: { by: 'B', fence: 2 } })
      expect(
        (await store.outputs(rows[0]!)).map((output) => [output.name, output.digest]).sort(),
      ).toEqual(
        [
          ['blob', blob('B')],
          ['result', bOutcome.outcome.outputs!.find((o) => o.name === 'result')!.digest],
        ].sort(),
      )
      expect(aOutcome.outcome.outputs).toEqual(bOutcome.outcome.outputs)
    })
  })
}
