/**
 * `@tangle-network/agent-runtime/derive` is the derivation ledger alone. A host that only derives
 * (a Postgres ingest worker) gets the ledger, both stores and `SqlAdapter` without the agent stack.
 * The case copies the built entry and the chunks it imports into a directory with no
 * `node_modules`, then derives from that copy in a fresh Node process: any package the entry
 * loaded at import would fail to resolve there. Reads the `dist/` that `pnpm build` wrote.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { findLiteralModuleSpecifiers } from '../../scripts/lib/static-imports.mjs'

const dist = resolve('dist')

/** The entry and every chunk it reaches, and each module specifier that is not a chunk. */
function closure(entry: string) {
  const files = new Set<string>()
  const external = new Set<string>()
  const queue = [entry]
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (files.has(file)) continue
    files.add(file)
    const source = readFileSync(file, 'utf8')
    for (const specifier of findLiteralModuleSpecifiers(source, file) as string[])
      if (specifier.startsWith('.')) queue.push(resolve(dirname(file), specifier))
      else external.add(specifier)
  }
  return { files: [...files], external: [...external].sort() }
}

const consumer = `
import { DatabaseSync } from 'node:sqlite'
import {
  createSqliteDerivationStore,
  DerivationValidationError,
  derivationKey,
  openDerivationLedger,
} from './derive.js'

const db = new DatabaseSync(':memory:')
const adapter = {
  async exec(sql, params = []) {
    return { rowsAffected: Number(db.prepare(sql).run(...params).changes) }
  },
  async query(sql, params = []) {
    return db.prepare(sql).all(...params)
  },
}
const ledger = openDerivationLedger({ store: await createSqliteDerivationStore(adapter) })
const request = {
  transform: { id: 'count', codeDigest: 'sha256:' + '0'.repeat(64), kind: 'code' },
  inputs: [{ name: 'source', digest: 'sha256:' + '1'.repeat(64) }],
}
let runs = 0
const run = async () => ({ result: { runs: ++runs } })
const first = await ledger.derive(request, run)
const second = await ledger.derive(request, run)
let refused
try {
  derivationKey({ ...request, transform: { ...request.transform, kind: 'model' } })
} catch (error) {
  refused = { validation: error instanceof DerivationValidationError, code: error.code }
}
const lineage = await ledger.lineage.readersOf(request.inputs[0].digest)
await ledger.close()
process.stdout.write(JSON.stringify({ first, second, runs, refused, readers: lineage.length }))
`

it('derives from the built entry with nothing but Node beside it', async () => {
  const entry = join(dist, 'derive.js')
  const { files, external } = closure(entry)
  expect(external.filter((specifier) => !specifier.startsWith('node:'))).toEqual([])

  const host = await mkdtemp(join(tmpdir(), 'derive-entry-'))
  onTestFinished(() => rm(host, { recursive: true, force: true }))
  for (const file of files) {
    const target = join(host, relative(dist, file))
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(file, target)
  }
  writeFileSync(join(host, 'consumer.mjs'), consumer)
  const child = spawnSync(process.execPath, ['consumer.mjs'], { cwd: host, encoding: 'utf8' })
  expect(child.status, child.stderr).toBe(0)
  const out = JSON.parse(child.stdout)
  expect(out.first).toMatchObject({ status: 'done', hit: false, result: { runs: 1 } })
  expect(out.second).toMatchObject({ status: 'done', hit: true, result: { runs: 1 } })
  expect(out.runs).toBe(1)
  expect(out.refused).toEqual({ validation: true, code: 'validation' })
  expect(out.readers).toBe(1)
}, 60_000)
