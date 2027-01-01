/**
 * Both CAD judges through `runBenchmarks`, with a stand-in `xvfb-run` on PATH: what a run keeps of a
 * score must name the OpenSCAD build, also when the design did not compile. Needs no OpenSCAD; the
 * live half of `mcad-bench.test.mts` reads the real program.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { runBenchmarks } from '../run-benchmarks'

// Called as `xvfb-run -a openscad --version` or `... -o <out> [options] <source>`.
const STAND_IN = `#!/bin/sh
case "$*" in *--version*) echo 'OpenSCAD version 2021.01' >&2; exit 0 ;; esac
while [ $# -gt 1 ]; do [ "$1" = -o ] && out=$2; shift; done
if grep -q broken "$1"; then echo 'ERROR: Parser error' >&2; exit 1; fi
grep -q nothing "$1" || cat > "$out" <<'STL'
solid tetrahedron
vertex 0 0 0
vertex 0 10 0
vertex 10 0 0
vertex 0 0 0
vertex 10 0 0
vertex 0 0 10
vertex 0 0 0
vertex 0 0 10
vertex 0 10 0
vertex 10 0 0
vertex 0 10 0
vertex 0 0 10
endsolid tetrahedron
STL
`

test('a kept CAD score names the OpenSCAD build that gave it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'openscad-stand-in-'))
  const path = process.env.PATH
  await writeFile(join(directory, 'xvfb-run'), STAND_IN, { mode: 0o755 })
  process.env.PATH = `${directory}${delimiter}${path ?? ''}`
  try {
    const { perTask, unavailable } = await runBenchmarks({
      benchmarks: ['mcad', 'cad-design'],
      cells: ['solid', 'broken', 'nothing'].map((label) => ({ label, model: 'none' })),
      n: 1,
      verifyJudge: false,
      routerBaseUrl: 'unused',
      routerKey: 'unused',
      runShot: async ({ cell }) => ({ artifact: `// ${cell.label}`, ok: true }),
    })
    assert.deepEqual(unavailable, [])
    const details = new Map(perTask.map((row) => [`${row.benchmark}/${row.cell}`, row.detail ?? '']))
    assert.equal(details.size, 6)
    for (const benchmark of ['mcad', 'cad-design']) {
      assert.equal(JSON.parse(details.get(`${benchmark}/solid`)!).openscad, '2021.01')
      assert.match(details.get(`${benchmark}/broken`)!, /^compile failed: [\s\S]*\(OpenSCAD 2021\.01\)$/)
      assert.match(details.get(`${benchmark}/nothing`)!, /produced no STL .*\(OpenSCAD 2021\.01\)$/)
    }
  } finally {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
    await rm(directory, { recursive: true, force: true })
  }
})
