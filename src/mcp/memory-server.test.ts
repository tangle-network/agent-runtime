import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ValidationError } from '../errors'
import {
  createMemoryToolServer,
  MEMORY_FILE_ENV,
  MEMORY_ITEMS_ENV,
  type MemoryItem,
  resolveMemoryFromEnv,
} from './memory-server'
import { requireJsonRpcResult } from './test-helpers'

const tmp = mkdtempSync(join(tmpdir(), 'memory-server-test-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const ITEMS: MemoryItem[] = [
  { id: 'mem-1', text: 'Always run the failing test before editing the fix', tags: ['testing'] },
  { id: 'mem-2', text: 'Prefer reading the traceback over guessing the module', source: 'run-7' },
  { id: 'mem-3', text: 'Pin the schema version before migrating rows', tags: ['db'] },
]

describe('createMemoryToolServer', () => {
  const server = createMemoryToolServer({ items: ITEMS })

  it('memory_search returns the seeded item ranked by lexical overlap', async () => {
    const res = await server.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'memory_search', arguments: { query: 'failing test run' } },
    })
    const { structuredContent: out } = requireJsonRpcResult<{
      structuredContent: { results: Array<{ id: string }> }
    }>(res)
    expect(out.results[0]?.id).toBe('mem-1')
  })

  it('memory_search respects k and the tags filter', async () => {
    const res = await server.handle({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'memory_search',
        arguments: { query: 'schema version test', k: 1, tags: ['db'] },
      },
    })
    const { structuredContent: out } = requireJsonRpcResult<{
      structuredContent: { results: Array<{ id: string }> }
    }>(res)
    expect(out.results.map((r) => r.id)).toEqual(['mem-3'])
  })

  it('refuses to serve an EMPTY memory (fail-closed ablation discipline)', () => {
    expect(() => createMemoryToolServer({ items: [] })).toThrow(ValidationError)
  })

  it('appends one JSONL retrieval-log row per memory_search (the holdout seam)', async () => {
    const logPath = join(tmp, 'logs', 'retrieval.jsonl')
    const logged = createMemoryToolServer({ items: ITEMS, logPath })
    await logged.handle({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'memory_search', arguments: { query: 'failing test' } },
    })
    const rows = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ query: 'failing test', k: 5 })
    expect(rows[0].returned[0]).toMatchObject({ id: 'mem-1' })
  })
})

describe('resolveMemoryFromEnv', () => {
  it('merges file + inline rows, inline winning on id collision', () => {
    const p = join(tmp, 'merge.jsonl')
    writeFileSync(p, `${JSON.stringify(ITEMS[0])}\n${JSON.stringify(ITEMS[1])}\n`)
    const inline: MemoryItem = { id: 'mem-1', text: 'inline override wins' }
    const resolved = resolveMemoryFromEnv({
      [MEMORY_FILE_ENV]: p,
      [MEMORY_ITEMS_ENV]: JSON.stringify([inline]),
    })
    expect(resolved.items).toHaveLength(2)
    expect(resolved.items.find((i) => i.id === 'mem-1')?.text).toBe('inline override wins')
  })
})
