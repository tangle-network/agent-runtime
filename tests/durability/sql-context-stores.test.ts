import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { markAsUncloneable } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { contentAddress } from '../../src/durable/content-address'
import { SQL_BLOB_CHUNK_CHARS, SQL_BLOB_CHUNK_MAX_BYTES } from '../../src/durable/sql-blob-chunks'
import { openSqlRunStore } from '../../src/durable/sql-run-store'
import type { CoordinationEvent } from '../../src/mcp/tools/coordination-events'
import { runGraph } from '../../src/runtime/supervise/graph'
import {
  createFencedSqlRunContext,
  getSqlSnapshotBlobFields,
} from '../../src/runtime/supervise/sql-run-context'
import type { SpawnEvent } from '../../src/runtime/supervise/types'
import { conformanceGraph } from '../helpers/durability/conformance-graph'
import { openSql } from '../helpers/durability/sql-adapter'

const paths: string[] = []
async function database() {
  const dir = await mkdtemp(join(tmpdir(), 'sql-context-stores-'))
  paths.push(dir)
  return openSql(join(dir, 'run.sqlite'))
}
afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('SQL context store invariants', () => {
  it('keeps restored JSON private and rejects a false result address', async () => {
    const db = await database()
    try {
      const run = await createFencedSqlRunContext(db.adapter, 'restore')
      const output = {
        files: [import.meta.url],
        verified: true,
        events: [{ text: 'π', fields: { z: [3, 2], a: null } }],
      }
      const ref = contentAddress(output)
      const producer = await run.acquire()
      try {
        const supplied = structuredClone(output)
        const writing = producer.context.blobs.put(ref, supplied)
        supplied.events[0]!.fields.z.length = 0
        await writing
        const read = (await producer.context.blobs.get(ref)) as typeof output
        read.events[0]!.fields.z.push(1)
        expect(await producer.context.blobs.get(ref)).toEqual(output)
      } finally {
        await producer.release()
      }
      const snapshot = await run.readSnapshot!()
      const first = (await snapshot.blobs.get(ref)) as typeof output
      expect(first).toEqual(output)
      first.events[0]!.fields.z.reverse()
      expect(await snapshot.blobs.get(ref)).toEqual(output)
      const writer = await (await openSqlRunStore(db.adapter, 'restore')).acquire()
      try {
        await writer.append({ kind: 'blobs', ref, value: { ...output, verified: false } })
      } finally {
        await writer.release()
      }
      await expect(run.readSnapshot!()).rejects.toThrow(/content hash/)
      await expect(run.acquire()).rejects.toThrow(/content hash/)
      expect(await getSqlSnapshotBlobFields(snapshot.blobs, ref, ['events'])).toEqual({
        events: output.events,
      })
      expect(await snapshot.blobs.get(ref)).toEqual(output)
    } finally {
      db.database.close()
    }
  })

  it('reads detached fields only from the exact verified snapshot reader', async () => {
    const db = await database()
    try {
      const run = await createFencedSqlRunContext(db.adapter, 'fields')
      const reserved = '__proto__'
      const nested = [{ constructor: [1] }]
      const output = { [reserved]: nested, toString: null, other: 'skip' }
      const ref = contentAddress(output)
      const lease = await run.acquire()
      try {
        await lease.context.blobs.put(ref, output)
        await lease.context.blobs.put(contentAddress(null), null)
        await lease.context.blobs.put(contentAddress([]), [])
        await expect(getSqlSnapshotBlobFields(lease.context.blobs, ref, [])).rejects.toThrow(
          /verified SQL/,
        )
      } finally {
        await lease.release()
      }
      const { blobs } = await run.readSnapshot!()
      for (const other of [run.blobs, Object.freeze({ ...blobs })]) {
        await expect(getSqlSnapshotBlobFields(other, ref, [])).rejects.toThrow(/verified SQL/)
      }
      const names = ['__proto__', 'toString', 'constructor', 'absent', '__proto__']
      const fields = await getSqlSnapshotBlobFields(blobs, ref, names)
      expect(Object.getPrototypeOf(fields!)).toBe(null)
      expect(Object.keys(fields!)).toEqual(['__proto__', 'toString'])
      expect(fields!.toString).toBeNull()
      const selected = fields![reserved] as typeof nested
      selected[0]!.constructor.push(2)
      expect(await getSqlSnapshotBlobFields(blobs, ref, ['__proto__'])).toEqual({
        [reserved]: nested,
      })
      expect(await blobs.get(ref)).toEqual(output)
      expect(await getSqlSnapshotBlobFields(blobs, ref, ['missing'])).toEqual({})
      expect(await getSqlSnapshotBlobFields(blobs, contentAddress(0), names)).toBeUndefined()
      for (const value of [null, []]) {
        expect(await getSqlSnapshotBlobFields(blobs, contentAddress(value), names)).toBeNull()
      }
    } finally {
      db.database.close()
    }
  })

  it('captures fields once and preserves the SQL envelope bytes and chain digest', async () => {
    const db = await database()
    try {
      const run = await createFencedSqlRunContext(db.adapter, 'serialization')
      const producer = await run.acquire()
      try {
        const fields = JSON.parse('{"z":"π","__proto__":{"nested":[1]},"a":false}')
        fields.omitted = undefined
        fields.numbers = [NaN, -0]
        const events = [
          { seq: 0, fields },
          { seq: 1, fields },
        ]
        const value = { events }
        const ref = contentAddress(value)
        const payload = JSON.stringify({ kind: 'blobs', ref, value })
        let reads = 0
        class Recording {
          toJSON() {
            throw new Error('caller serialization hook was invoked')
          }
        }
        const supplied = Object.defineProperty(new Recording(), 'events', {
          enumerable: true,
          get() {
            reads++
            return events
          },
        })
        const writing = producer.context.blobs.put(ref, supplied)
        Object.getOwnPropertyDescriptor(fields, '__proto__')?.value.nested.push(2)
        events.length = 0
        await writing
        expect(reads).toBe(1)
        const id = createHash('sha256').update('1\0\0').update(payload).digest('hex')
        const row = db.database
          .prepare('SELECT id, parent, revision, payload FROM agent_run_records')
          .get()
        expect(row).toEqual({ id, parent: '', revision: 1, payload })
        const cut = await run.readSnapshot!()
        expect(cut.head).toBe(id)
        const first = (await cut.blobs.get(ref)) as typeof value
        expect(Object.hasOwn(first.events[0]!.fields, '__proto__')).toBe(true)
        expect(Object.getPrototypeOf(first.events[0]!.fields)).toBe(Object.prototype)
        Object.getOwnPropertyDescriptor(first.events[0]!.fields, '__proto__')?.value.nested.pop()
        const second = await cut.blobs.get(ref)
        expect(JSON.stringify({ kind: 'blobs', ref, value: second })).toBe(payload)
      } finally {
        await producer.release()
      }
    } finally {
      db.database.close()
    }
  })

  it('publishes nested arrays and wide objects once, with native JSON bytes and isolated reads', async () => {
    const db = await database()
    try {
      const run = await createFencedSqlRunContext(db.adapter, 'parts')
      const lease = await run.acquire()
      try {
        const block = Array.from({ length: 1200 }, (_, i) => ({ text: '記録'.repeat(40), i }))
        const value = {
          blocks: [block, block],
          fields: Object.fromEntries(block.map((row) => [`field-${row.i}`, row])),
          ['__proto__']: block,
          omitted: undefined,
        }
        const ref = contentAddress(value)
        const payload = JSON.stringify({ kind: 'blobs', ref, value })
        const first = lease.context.blobs.put(ref, value)
        const second = lease.context.blobs.put(ref, value)
        block[0]!.text = ''
        await Promise.all([first, second])
        // The value is larger than an inline record: bounded chunk rows hold its exact
        // native JSON text, and the one committed record names their digest.
        const text = payload.slice('{"kind":"blobs","ref":"","value":'.length + ref.length, -1)
        const digest = createHash('sha256').update(text).digest('hex')
        const stored = { digest, length: text.length }
        expect(db.database.prepare('SELECT payload FROM agent_run_records').all()).toEqual([
          { payload: JSON.stringify({ kind: 'blobs', ref, stored }) },
        ])
        const chunks = db.database
          .prepare('SELECT char_start, data FROM agent_run_blobs ORDER BY char_start')
          .all() as { char_start: number; data: string }[]
        expect(chunks.length).toBeGreaterThan(1)
        expect(chunks.map((row) => row.data).join('')).toBe(text)
        const output = (await lease.context.blobs.get(ref)) as typeof value
        output.blocks[0]![0]!.text = 'edited'
        expect(output.blocks[1]![0]!.text).toBe('記録'.repeat(40))
        expect(Object.getPrototypeOf(output)).toBe(Object.prototype)
        expect(Object.hasOwn(output, '__proto__')).toBe(true)
        expect(JSON.stringify(await lease.context.blobs.get(ref))).toBe(
          JSON.stringify(JSON.parse(payload).value),
        )
      } finally {
        await lease.release()
      }
    } finally {
      db.database.close()
    }
  })

  it('captures an aliased getter once before yielding and preserves its effects on later fields', async () => {
    const db = await database()
    try {
      const run = await createFencedSqlRunContext(db.adapter, 'accessors')
      const lease = await run.acquire()
      try {
        let reads = 0
        const later = { index: 0 }
        const shared = {
          get index() {
            later.index = ++reads
            return reads
          },
        }
        const expected = [{ index: 1 }, { index: 1 }, { index: 1 }]
        const ref = contentAddress(expected)
        const put = lease.context.blobs.put(ref, [shared, shared, later])
        expect(reads).toBe(1)
        later.index = 9
        await put
        expect(await lease.context.blobs.get(ref)).toEqual(expected)
      } finally {
        await lease.release()
      }
    } finally {
      db.database.close()
    }
  })

  it('refuses sparse input whose holes acquire nulls during serialization', async () => {
    const db = await database()
    try {
      const run = await createFencedSqlRunContext(db.adapter, 'holes')
      const lease = await run.acquire()
      try {
        const sparse = new Array<number>(3)
        sparse[0] = 1
        sparse[2] = 3
        const digest = createHash('sha256').update('[1,,3]').digest('hex')
        expect(contentAddress(sparse)).toBe(`sha256:${digest}`)
        await expect(lease.context.blobs.put(contentAddress(sparse), sparse)).rejects.toThrow(
          /content hash/,
        )
      } finally {
        await lease.release()
      }
      expect((await run.readSnapshot!()).revision).toBe(0)
    } finally {
      db.database.close()
    }
  })

  it.each(['input', 'serialized'])(
    'refuses a lossy round trip even when the address matches the %s',
    async (side) => {
      const db = await database()
      try {
        const run = await createFencedSqlRunContext(db.adapter, 'lossy')
        const producer = await run.acquire()
        const artifact = { events: [{ at: new Date(0) }] }
        const ref = contentAddress(
          side === 'input' ? artifact : JSON.parse(JSON.stringify(artifact)),
        )
        try {
          await expect(producer.context.blobs.put(ref, artifact)).rejects.toThrow(/content hash/)
          expect(producer.signal.aborted).toBe(true)
        } finally {
          await producer.release()
        }
        expect((await run.readSnapshot!()).revision).toBe(0)
      } finally {
        db.database.close()
      }
    },
  )

  it('reopens queued blob writes in order across a rejected admission and immediate release', async () => {
    const db = await database()
    try {
      const run = await createFencedSqlRunContext(db.adapter, 'queued')
      const lease = await run.acquire()
      const text = `${'z'.repeat(SQL_BLOB_CHUNK_CHARS - 2)}😀\n`.repeat(3)
      const source = { files: [{ content: text }] }
      const before = contentAddress(source)
      const plain = contentAddress(text)
      const first = lease.context.blobs.put(before, source)
      const rejected = { invalid: true }
      markAsUncloneable(rejected)
      expect(() => lease.context.blobs.put(before, rejected)).toThrow(/structured-cloneable/)
      const second = lease.context.blobs.put(plain, text)
      source.files[0]!.content = 'changed'
      const after = contentAddress(source)
      const third = lease.context.blobs.put(after, source)
      source.files.length = 0
      await Promise.all([first, second, third, lease.release()])
      const reopened = await createFencedSqlRunContext(db.adapter, 'queued')
      const snapshot = await reopened.readSnapshot!()
      expect(await snapshot.blobs.get(before)).toEqual({ files: [{ content: text }] })
      expect(await snapshot.blobs.get(plain)).toBe(text)
      expect(await snapshot.blobs.get(after)).toEqual({ files: [{ content: 'changed' }] })
      const rows = db.database
        .prepare('SELECT payload FROM agent_run_records ORDER BY revision')
        .all() as { payload: string }[]
      expect(rows.map(({ payload }) => JSON.parse(payload).ref)).toEqual([before, plain, after])
    } finally {
      db.database.close()
    }
  })

  it('refuses uncloneable input at admission and leaves the lease usable', async () => {
    const db = await database()
    try {
      const run = await createFencedSqlRunContext(db.adapter, 'admission')
      const lease = await run.acquire()
      try {
        const ref = contentAddress({})
        const opaque = { ignored: true }
        markAsUncloneable(opaque)
        const proxy = new Proxy(
          {},
          {
            ownKeys() {
              throw new Error('proxy trap invoked')
            },
          },
        )
        for (const value of [proxy, { toJSON: () => ({}) }, { opaque }]) {
          expect(() => lease.context.blobs.put(ref, value)).toThrow(/structured-cloneable/)
        }
        const exotic = Object.setPrototypeOf(new Map(), Object.prototype)
        exotic.ignored = true
        await lease.context.blobs.put(ref, exotic)
        expect(await lease.context.blobs.get(ref)).toEqual({})
        expect((await run.readSnapshot!()).revision).toBe(1)
      } finally {
        await lease.release()
      }
    } finally {
      db.database.close()
    }
  })

  it('refuses a view of shared memory before publishing it', async () => {
    const db = await database()
    try {
      const run = await createFencedSqlRunContext(db.adapter, 'shared-memory')
      const lease = await run.acquire()
      try {
        // A structured clone keeps a SharedArrayBuffer shared, so the caller could still change it.
        const bytes = new Uint8Array(new SharedArrayBuffer(4))
        bytes.set([1, 2, 3, 4])
        const value = { events: [{ bytes }] }
        const writing = lease.context.blobs.put(contentAddress(value), value)
        bytes[0] = 9
        await expect(writing).rejects.toThrow(/SharedArrayBuffer/)
        expect(lease.signal.aborted).toBe(true)
      } finally {
        await lease.release()
      }
      expect((await run.readSnapshot!()).revision).toBe(0)
    } finally {
      db.database.close()
    }
  })

  it('rejects an invalid atomic group without exposing its valid prefix, and aborts its owner', async () => {
    const db = await database()
    try {
      const context = await createFencedSqlRunContext(db.adapter, 'r')
      const lease = await context.acquire()
      await lease.context.journal.beginTree('r', '2026-09-24T00:00:00.000Z')
      const root: SpawnEvent = {
        kind: 'spawned',
        id: 'r',
        label: 'root',
        runtime: 'inline',
        budget: { maxIterations: 5, maxTokens: 100 },
        seq: 0,
        at: '2026-09-24T00:00:00.000Z',
      }
      await expect(
        lease.context.journal.appendEvents!('r', [
          root,
          {
            kind: 'execution-input',
            id: 'missing-child',
            taskRef: 'sha256:missing',
            seq: 0,
            at: root.at,
          },
        ]),
      ).rejects.toThrow()
      expect(lease.signal.aborted).toBe(true)
      await lease.release()
      expect(await context.journal.loadTree('r')).toEqual([])
      const next = await context.acquire()
      try {
        await next.context.journal.appendEvents!('r', [root])
        expect(await next.context.journal.loadTree('r')).toEqual([root])
      } finally {
        await next.release()
      }
    } finally {
      db.database.close()
    }
  })

  it('replays owner-scoped coordination with original bus stamps and no invented delivery outcome', async () => {
    const db = await database()
    try {
      const first = await createFencedSqlRunContext(db.adapter, 'r')
      const lease = await first.acquire()
      const instruction = {
        receiptId: 'receipt',
        kind: 'steer' as const,
        toWorker: 'w',
        instruction: 'retain this evidence',
        instructionDigest: `sha256:${'a'.repeat(64)}`,
        interrupt: false,
      }
      const events: CoordinationEvent[] = [
        { type: 'instruction', instruction },
        {
          type: 'delivery-attempt',
          attempt: {
            receiptId: instruction.receiptId,
            kind: instruction.kind,
            toWorker: instruction.toWorker,
            instructionDigest: instruction.instructionDigest,
            interrupt: false,
          },
        },
      ]
      for (const [seq, event] of events.entries()) {
        await lease.context.coordinationLog!.append(
          'r',
          { seq, at: 1000 + seq, priority: 0, event },
          'root-owner',
        )
      }
      await lease.context.coordinationLog!.append(
        'r',
        { seq: 0, at: 9000, priority: 2, event: events[0]! },
        'nested-owner',
      )
      await lease.release()
      const second = await createFencedSqlRunContext(db.adapter, 'r')
      const prior = await second.coordinationLog!.load('r', 'root-owner')
      expect(prior.continuations).toEqual([instruction])
      expect(prior.deliveryEvidence).toEqual([events[1]])
      expect(prior.records.map(({ seq, at }) => ({ seq, at }))).toEqual([
        { seq: 0, at: 1000 },
        { seq: 1, at: 1001 },
      ])
      expect((await second.coordinationLog!.load('r', 'nested-owner')).records).toHaveLength(1)
      expect((await second.coordinationLog!.load('another-run')).records).toEqual([])
    } finally {
      db.database.close()
    }
  })

  it('stores large blobs in bounded chunks and refuses missing or altered chunk text', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'sql-context-stores-')), 'run.sqlite')
    paths.push(dirname(path))
    let largest = 0
    const db = openSql(path, (when, sql, params) => {
      if (when === 'before' && sql.includes('INSERT INTO agent_run_blobs'))
        largest = Math.max(largest, Buffer.byteLength(String(params[3])))
    })
    try {
      // A surrogate pair straddles the first chunk boundary of a naive split.
      const prefix = '{"files":[{"path":"session.jsonl","content":"'
      const content = `${'a'.repeat(SQL_BLOB_CHUNK_CHARS - 1 - prefix.length)}😀${'記'.repeat(SQL_BLOB_CHUNK_CHARS * 2)}`
      const value = { files: [{ path: 'session.jsonl', content }] }
      expect(JSON.stringify(value).charCodeAt(SQL_BLOB_CHUNK_CHARS - 1)).toBe(0xd83d)
      const ref = contentAddress(value)
      const run = await createFencedSqlRunContext(db.adapter, 'chunks')
      const lease = await run.acquire()
      try {
        await lease.context.blobs.put(ref, value)
      } finally {
        await lease.release()
      }
      expect(largest).toBeGreaterThan(0)
      expect(largest).toBeLessThanOrEqual(SQL_BLOB_CHUNK_MAX_BYTES)
      // Reading back hands JavaScript no string over 32 Ki characters: V8 puts a string over
      // 128 KiB in large-object space, which only a major GC frees, and on 15 Dec those major
      // GCs held a 30 x 16 MiB replay's loop 200-340 ms under CPU pressure.
      let longestRead = 0
      const query = db.adapter.query.bind(db.adapter)
      db.adapter.query = async <Row>(sql: string, params?: readonly unknown[]) => {
        const rows = await query<Row>(sql, params)
        if (sql.includes('agent_run_blobs'))
          for (const row of rows)
            for (const field of Object.values(row as Record<string, unknown>))
              if (typeof field === 'string') longestRead = Math.max(longestRead, field.length)
        return rows
      }
      expect(await (await run.readSnapshot!()).blobs.get(ref)).toEqual(value)
      expect(longestRead).toBeGreaterThan(0)
      expect(longestRead).toBeLessThanOrEqual(32 * 1024)
      db.adapter.query = query
      db.database.exec(
        "UPDATE agent_run_blobs SET data = substr(data, 1, length(data) - 1) || 'x' WHERE char_start = (SELECT MAX(char_start) FROM agent_run_blobs)",
      )
      await expect((await run.readSnapshot!()).blobs.get(ref)).rejects.toThrow(
        /corrupt stored blob/,
      )
      db.database.exec('DELETE FROM agent_run_blobs WHERE char_start > 0')
      await expect((await run.readSnapshot!()).blobs.get(ref)).rejects.toThrow(
        /missing stored blob/,
      )
    } finally {
      db.database.close()
    }
  })

  it('defers a large inline record and still refuses its false result address on read', async () => {
    const db = await database()
    try {
      const value = { content: 'transcript line\n'.repeat(8192) }
      const ref = contentAddress({ ...value, content: '' })
      const writer = await (await openSqlRunStore(db.adapter, 'false-large')).acquire()
      try {
        await writer.append({ kind: 'blobs', ref, value })
      } finally {
        await writer.release()
      }
      const run = await createFencedSqlRunContext(db.adapter, 'false-large')
      const lease = await run.acquire()
      try {
        await expect(lease.context.blobs.get(ref)).rejects.toThrow(/content hash/)
      } finally {
        await lease.release()
      }
    } finally {
      db.database.close()
    }
  })

  it('refuses a non-retained custom executor before running a graph', async () => {
    const db = await database()
    let called = false
    try {
      const context = await createFencedSqlRunContext(db.adapter, 'r')
      await expect(
        runGraph(conformanceGraph(), {
          runContext: context,
          makeLeafAgent: () => {
            called = true
            throw new Error('must not execute')
          },
          brain: async () => {
            called = true
            throw new Error('must not execute')
          },
        }),
      ).rejects.toThrow(/retained|provider|SQL/)
      expect(called).toBe(false)
      expect(await context.journal.loadTree('r')).toBeUndefined()
    } finally {
      db.database.close()
    }
  })
})
