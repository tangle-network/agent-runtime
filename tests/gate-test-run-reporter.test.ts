import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/*
 * The gate reporter's line through a real vitest run: beelink-gate (dotfiles-private
 * beelink_gate_timing.py) ends a red as inconclusive only when this line says every failed case
 * failed only a timing ceiling, and its host was under CPU pressure. agent-runtime #3202 (15 Dec)
 * went red on a 358 ms turn against a 200 ms ceiling at host CPU some avg60 37.7.
 */
const root = fileURLToPath(new URL('..', import.meta.url))
const config = 'tests/fixtures/gate-test-run/vitest.config.ts'

function gateRun(cases: string) {
  // The child is its own vitest run, not a worker of this one.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')),
  )
  const child = spawnSync(
    process.execPath,
    ['node_modules/vitest/vitest.mjs', 'run', '--config', config],
    {
      cwd: root,
      env: { ...env, GATE_CASES: cases, NO_COLOR: '1', BEELINK_GATE_RUN: '4242.1797390000.1234' },
      encoding: 'utf8',
      timeout: 120_000,
    },
  )
  const lines = child.stdout.split('\n').filter((line) => line.startsWith('gate: test-run '))
  expect(lines, `${child.stdout}\n${child.stderr}`).toHaveLength(1)
  return { status: child.status, run: JSON.parse(lines[0]!.slice('gate: test-run '.length)) }
}

describe('gate test-run reporter', () => {
  it('counts a case that failed only its timing ceiling, with the measurement', () => {
    const { status, run } = gateRun('timing')
    expect(status).toBe(1)
    expect(run).toEqual({
      runner: 'vitest',
      gate_run: '4242.1797390000.1234',
      reason: 'failed',
      failed: 1,
      timing_failed: 1,
      errors: 0,
      timing: [
        {
          test: 'ceilings.case.ts > ceilings > writes a large blob without one long turn',
          name: 'sql-blob-write loop delay max',
          measured_ms: 358.2,
          ceiling_ms: 200,
        },
      ],
    })
  }, 150_000)

  it('counts a value assertion, alone or beside a ceiling in one case, as no timing failure', () => {
    const { status, run } = gateRun('mixed')
    expect(status).toBe(1)
    expect(run).toMatchObject({ failed: 3, timing_failed: 1, errors: 0 })
    expect(run.timing.map((row: { name: string }) => row.name)).toEqual([
      'sql-blob-write loop delay max',
    ])
  }, 150_000)
})
